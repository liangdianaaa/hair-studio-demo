/**
 * 美发工作室次卡会员系统 — 核心状态机（V4 功能完善版，纯标准 JS，兼容微信小程序 / 浏览器预览 / ESM/CJS）
 *
 * 核心业务规则（不可破坏）：
 * - 一人一卡（memberId、memberCode、手机号唯一；无手机号时拦截同名重办）
 * - 初始购卡 10 次、每次服务扣 1 次、每次续费 +10 次累加、长期有效、不清零
 * - 余额不足（< 1）严禁扣减，杜绝负数余额
 * - 每笔开卡 / 核销 / 续费 / 误扣撤销均有可追溯审计流水
 * - 误扣只能通过撤销纠正，不提供直接修改余额的接口
 * - 低余次阈值统一沿用 LOW_BALANCE_THRESHOLD = 1（≤ 1）
 * - 不做普通散客收银
 *
 * 工程与安全边界：
 * 1. 严格角色权限隔离：owner（店长）可执行管理与查询全部会员；member（普通会员）仅可查看本人脱敏信息与本人流水，严禁越权。
 * 2. 复合幂等（memberId:action:opId）+ 单会员互斥锁 + 乐观版本号 + 异常回滚。
 * 3. 当前为本地存储原型（wx.getStorageSync / localStorage / 内存），真实微信登录、服务端鉴权与数据库待后续独立接入。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.HairCardCore = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const STORAGE_KEY = "HAIR_STUDIO_MEMBERSHIP_V3_STATE";
  const INITIAL_SESSIONS = 10;
  const RENEW_SESSIONS = 10;
  const CONSUME_SESSIONS = 1;
  const LOW_BALANCE_THRESHOLD = 1;
  const ROLES = Object.freeze({
    OWNER: "owner",
    MEMBER: "member",
  });

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function normalizeCode(raw) {
    return String(raw == null ? "" : raw).replace(/\s+/g, "").trim();
  }

  function formatMemberCode(raw) {
    const clean = normalizeCode(raw);
    if (/^\d{8}$/.test(clean)) {
      return clean.slice(0, 4) + " " + clean.slice(4);
    }
    return clean;
  }

  function maskPhone(phone) {
    const digits = String(phone == null ? "" : phone).replace(/\D/g, "");
    if (digits.length === 11) {
      return digits.slice(0, 3) + "****" + digits.slice(7);
    }
    const trimmed = String(phone == null ? "" : phone).trim();
    return trimmed || "未留号码";
  }

  function createMemoryStorage() {
    const map = Object.create(null);
    return {
      getItem(k) {
        return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null;
      },
      setItem(k, v) {
        map[k] = String(v);
      },
      removeItem(k) {
        delete map[k];
      },
    };
  }

  function detectDefaultStorage() {
    try {
      if (
        typeof wx !== "undefined" &&
        typeof wx.getStorageSync === "function" &&
        typeof wx.setStorageSync === "function"
      ) {
        return {
          getItem(k) {
            const v = wx.getStorageSync(k);
            return v === "" || v === undefined || v === null ? null : String(v);
          },
          setItem(k, v) {
            wx.setStorageSync(k, String(v));
          },
          removeItem(k) {
            if (typeof wx.removeStorageSync === "function") wx.removeStorageSync(k);
          },
        };
      }
    } catch (_) {}
    try {
      if (typeof localStorage !== "undefined" && localStorage !== null) {
        return localStorage;
      }
    } catch (_) {}
    return createMemoryStorage();
  }

  class StoreError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "StoreError";
      this.code = code;
    }
  }

  class HairCardStore {
    constructor(options) {
      const opts = options || {};
      this.storage = opts.storage || detectDefaultStorage();
      this.storageKey = opts.storageKey || STORAGE_KEY;
      this.strictAuth = Boolean(opts.strictAuth);
      this._memberLocks = new Set();
      this._state = this._loadState();
    }

    _emptyState() {
      return {
        schemaVersion: 3,
        nextSeq: 1,
        nextMemberNum: 80210004,
        cards: {},
        opRegistry: {},
        logs: [],
      };
    }

    _loadState() {
      try {
        const raw = this.storage.getItem(this.storageKey);
        if (!raw) return this._emptyState();
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || !parsed.cards || !parsed.opRegistry || !Array.isArray(parsed.logs)) {
          return this._emptyState();
        }
        if (typeof parsed.nextMemberNum !== "number") {
          parsed.nextMemberNum = 80210004;
        }
        return parsed;
      } catch (_) {
        return this._emptyState();
      }
    }

    _persist() {
      const serialized = JSON.stringify(this._state);
      this.storage.setItem(this.storageKey, serialized);
    }

    _normalizeNonEmpty(val, field) {
      const s = String(val == null ? "" : val).trim();
      if (!s) throw new StoreError("INVALID_ARGUMENT", field + " 不能为空");
      return s;
    }

    _assertOwner(actor) {
      if (!actor) {
        if (this.strictAuth) {
          throw new StoreError("FORBIDDEN", "缺少操作权限身份，仅店长可执行该操作");
        }
        return;
      }
      if (actor.role !== ROLES.OWNER) {
        throw new StoreError("FORBIDDEN", "权限不足：普通会员无权执行店务管理操作");
      }
    }

    assertOwnerAccess(actor) {
      this._assertOwner(actor);
      return true;
    }

    _assertMemberSelfOrOwner(actor, memberId) {
      if (!actor) {
        throw new StoreError("FORBIDDEN", "缺少访问身份，请先登录后查看");
      }
      if (actor.role === ROLES.OWNER) return;
      if (actor.role === ROLES.MEMBER && String(actor.memberId || "").trim() === String(memberId || "").trim()) {
        return;
      }
      throw new StoreError("FORBIDDEN", "权限不足：仅可查看本人的会员次卡与服务记录");
    }

    _sanitizeCardForMember(card) {
      if (!card) return null;
      const copy = clone(card);
      delete copy.phonePrivate;
      return copy;
    }

    _sanitizeLogForMember(log) {
      const copy = clone(log);
      delete copy.operator;
      return copy;
    }

    _generateMemberId() {
      let candidate = String(this._state.nextMemberNum++);
      while (this._state.cards[candidate]) {
        candidate = String(this._state.nextMemberNum++);
      }
      return candidate;
    }

    _runAtomic(memberId, action, opId, expectedVersion, actor, mutator) {
      this._assertOwner(actor);
      const mid = this._normalizeNonEmpty(memberId, "会员编号");
      const oid = this._normalizeNonEmpty(opId, "操作单号");
      const act = this._normalizeNonEmpty(action, "操作类型");
      const compositeKey = mid + ":" + act + ":" + oid;

      if (this._memberLocks.has(mid)) {
        throw new StoreError("CONCURRENT_LOCK", "该会员当前有进行中的次卡操作，请稍候重试");
      }
      this._memberLocks.add(mid);
      const snapshot = clone(this._state);
      try {
        this._state = this._loadState();

        const existingOp = this._state.opRegistry[oid];
        if (existingOp) {
          if (existingOp.compositeKey === compositeKey) {
            return {
              ok: true,
              idempotent: true,
              opId: oid,
              action: act,
              card: clone(this._state.cards[mid] || existingOp.resultSnapshot.card),
              log: clone(existingOp.resultSnapshot.log),
            };
          }
          throw new StoreError(
            "IDEMPOTENCY_CONFLICT",
            "操作单号 [" +
              oid +
              "] 已被用于会员 [" +
              existingOp.memberId +
              "] 的 [" +
              existingOp.action +
              "] 操作，禁止跨会员或跨操作类型复用"
          );
        }

        const existingCard = this._state.cards[mid];
        if (expectedVersion !== undefined && expectedVersion !== null) {
          const curVer = existingCard ? existingCard.version : 0;
          if (Number(expectedVersion) !== curVer) {
            throw new StoreError(
              "VERSION_CONFLICT",
              "卡片数据已更新（期望版本 " + expectedVersion + "，当前版本 " + curVer + "），请刷新后重试"
            );
          }
        }

        const out = mutator(mid, oid);
        if (out.card.balance < 0) {
          throw new StoreError("NEGATIVE_BALANCE_GUARD", "安全拦截：余额不可为负数");
        }
        this._state.opRegistry[oid] = {
          memberId: mid,
          action: act,
          compositeKey: compositeKey,
          resultSnapshot: {
            card: clone(out.card),
            log: clone(out.log),
          },
          createdAt: out.log.createdAt,
        };
        this._persist();
        return {
          ok: true,
          idempotent: false,
          opId: oid,
          action: act,
          card: clone(out.card),
          log: clone(out.log),
        };
      } catch (err) {
        this._state = snapshot;
        throw err;
      } finally {
        this._memberLocks.delete(mid);
      }
    }

    createCard(params) {
      const p = params || {};
      this._assertOwner(p.actor);
      this._state = this._loadState();
      const rawId = String(p.memberId || "").trim() || this._generateMemberId();
      const cleanId = normalizeCode(rawId);
      const name = this._normalizeNonEmpty(p.memberName, "会员姓名");

      const rawPhone = String(p.phonePrivate == null ? "" : p.phonePrivate).trim();
      const phoneDigits = rawPhone.replace(/\D/g, "");
      if (rawPhone && !/^1\d{10}$/.test(phoneDigits)) {
        throw new StoreError("INVALID_PHONE", "手机号格式不正确，请输入 11 位手机号或留空");
      }

      const phoneMasked = p.phoneMasked ? String(p.phoneMasked).trim() : maskPhone(phoneDigits);
      const operator = String(p.operator || "主理人").trim();
      const note = String(p.note || "首次办理十次美发会员卡（长期有效）").trim();

      return this._runAtomic(cleanId, "CREATE", p.opId, p.expectedVersion, p.actor, (mid, oid) => {
        if (this._state.cards[mid]) {
          throw new StoreError("CARD_ALREADY_EXISTS", "一人一卡：该会员已拥有次卡，如需增加次数请使用续费（+10次）");
        }

        const existingList = Object.keys(this._state.cards).map((k) => this._state.cards[k]);
        if (phoneDigits) {
          const dupPhone = existingList.find((c) => c.phonePrivate === phoneDigits);
          if (dupPhone) {
            throw new StoreError(
              "DUPLICATE_MEMBER",
              "一人一卡：手机号已被会员「" + dupPhone.memberName + "」（" + dupPhone.memberCode + "）绑定，请勿重复办卡"
            );
          }
        } else {
          const dupName = existingList.find((c) => c.memberName === name);
          if (dupName) {
            throw new StoreError(
              "DUPLICATE_MEMBER",
              "已存在同名会员「" + name + "」（" + dupName.memberCode + "），请填写手机号区分或先查找确认是否已有次卡"
            );
          }
        }

        const ts = nowIso();
        const card = {
          memberId: mid,
          memberCode: formatMemberCode(mid),
          memberName: name,
          phoneMasked: phoneMasked,
          phonePrivate: phoneDigits || "",
          balance: INITIAL_SESSIONS,
          totalPurchased: INITIAL_SESSIONS,
          totalConsumed: 0,
          permanent: true,
          validLabel: "长期有效",
          version: 1,
          createdAt: ts,
          updatedAt: ts,
        };
        const log = {
          seq: this._state.nextSeq++,
          opId: oid,
          memberId: mid,
          memberCode: card.memberCode,
          memberName: name,
          action: "CREATE",
          actionLabel: "首次开卡",
          delta: INITIAL_SESSIONS,
          balanceBefore: 0,
          balanceAfter: INITIAL_SESSIONS,
          operator: operator,
          note: note,
          revoked: false,
          createdAt: ts,
        };
        this._state.cards[mid] = card;
        this._state.logs.unshift(log);
        return { card, log };
      });
    }

    consume(params) {
      const p = params || {};
      const operator = String(p.operator || "主理人").trim();
      const note = String(p.note || "到店美发服务核销 1 次").trim();
      return this._runAtomic(normalizeCode(p.memberId), "CONSUME", p.opId, p.expectedVersion, p.actor, (mid, oid) => {
        const card = this._state.cards[mid];
        if (!card) {
          throw new StoreError("CARD_NOT_FOUND", "未找到该会员次卡，请先开卡（不支持散客收银）");
        }
        if (card.balance < CONSUME_SESSIONS) {
          throw new StoreError("INSUFFICIENT_BALANCE", "次卡余额不足（当前剩余 0 次），禁止扣减，请先续费 10 次");
        }
        const before = card.balance;
        const after = before - CONSUME_SESSIONS;
        const ts = nowIso();
        card.balance = after;
        card.totalConsumed += CONSUME_SESSIONS;
        card.version += 1;
        card.updatedAt = ts;
        const log = {
          seq: this._state.nextSeq++,
          opId: oid,
          memberId: mid,
          memberCode: card.memberCode,
          memberName: card.memberName,
          action: "CONSUME",
          actionLabel: "服务核销",
          delta: -CONSUME_SESSIONS,
          balanceBefore: before,
          balanceAfter: after,
          operator: operator,
          note: note,
          revoked: false,
          createdAt: ts,
        };
        this._state.logs.unshift(log);
        return { card, log };
      });
    }

    renew(params) {
      const p = params || {};
      const operator = String(p.operator || "主理人").trim();
      const note = String(p.note || "次卡续费累加 10 次（长期有效）").trim();
      return this._runAtomic(normalizeCode(p.memberId), "RENEW", p.opId, p.expectedVersion, p.actor, (mid, oid) => {
        const card = this._state.cards[mid];
        if (!card) {
          throw new StoreError("CARD_NOT_FOUND", "未找到该会员次卡，请先开卡");
        }
        const before = card.balance;
        const after = before + RENEW_SESSIONS;
        const ts = nowIso();
        card.balance = after;
        card.totalPurchased += RENEW_SESSIONS;
        card.version += 1;
        card.updatedAt = ts;
        const log = {
          seq: this._state.nextSeq++,
          opId: oid,
          memberId: mid,
          memberCode: card.memberCode,
          memberName: card.memberName,
          action: "RENEW",
          actionLabel: "次卡续费",
          delta: RENEW_SESSIONS,
          balanceBefore: before,
          balanceAfter: after,
          operator: operator,
          note: note,
          revoked: false,
          createdAt: ts,
        };
        this._state.logs.unshift(log);
        return { card, log };
      });
    }

    revokeConsume(params) {
      const p = params || {};
      const targetOpId = this._normalizeNonEmpty(p.targetOpId, "原核销单号");
      const operator = String(p.operator || "主理人").trim();
      const reason = String(p.reason || "误扣核销撤销，退回 1 次").trim();
      return this._runAtomic(normalizeCode(p.memberId), "REVOKE", p.opId, p.expectedVersion, p.actor, (mid, oid) => {
        const card = this._state.cards[mid];
        if (!card) {
          throw new StoreError("CARD_NOT_FOUND", "未找到该会员次卡");
        }
        const targetLog = this._state.logs.find(
          (item) => item.opId === targetOpId && item.memberId === mid && item.action === "CONSUME"
        );
        if (!targetLog) {
          throw new StoreError("LOG_NOT_FOUND", "未找到对应的核销记录，无法撤销");
        }
        if (targetLog.revoked) {
          throw new StoreError("ALREADY_REVOKED", "该笔核销记录已撤销，不可重复撤销");
        }
        const before = card.balance;
        const after = before + CONSUME_SESSIONS;
        const ts = nowIso();
        targetLog.revoked = true;
        targetLog.revokedByOpId = oid;
        targetLog.revokedAt = ts;
        targetLog.revokedBy = operator;

        card.balance = after;
        card.totalConsumed = Math.max(0, card.totalConsumed - CONSUME_SESSIONS);
        card.version += 1;
        card.updatedAt = ts;

        const log = {
          seq: this._state.nextSeq++,
          opId: oid,
          relatedOpId: targetOpId,
          memberId: mid,
          memberCode: card.memberCode,
          memberName: card.memberName,
          action: "REVOKE",
          actionLabel: "误扣撤销",
          delta: CONSUME_SESSIONS,
          balanceBefore: before,
          balanceAfter: after,
          operator: operator,
          note: reason,
          revoked: false,
          createdAt: ts,
        };
        this._state.logs.unshift(log);
        return { card, log };
      });
    }

    revokeRenew(params) {
      const p = params || {};
      const targetOpId = this._normalizeNonEmpty(p.targetOpId, "原续费单号");
      const operator = String(p.operator || "主理人").trim();
      const reason = String(p.reason || "误续费撤销，扣回 10 次").trim();
      return this._runAtomic(normalizeCode(p.memberId), "REVOKE_RENEW", p.opId, p.expectedVersion, p.actor, (mid, oid) => {
        const card = this._state.cards[mid];
        if (!card) {
          throw new StoreError("CARD_NOT_FOUND", "未找到该会员次卡");
        }
        const targetLog = this._state.logs.find(
          (item) => item.opId === targetOpId && item.memberId === mid && item.action === "RENEW"
        );
        if (!targetLog) {
          throw new StoreError("LOG_NOT_FOUND", "未找到对应的续费记录，无法撤销");
        }
        if (targetLog.revoked) {
          throw new StoreError("ALREADY_REVOKED", "该笔续费记录已撤销，不可重复撤销");
        }
        const deductSessions = Number(targetLog.delta) > 0 ? Number(targetLog.delta) : RENEW_SESSIONS;
        if (card.balance < deductSessions) {
          throw new StoreError(
            "INSUFFICIENT_BALANCE",
            "当前余次不足（剩余 " +
              card.balance +
              " 次，不足扣回 " +
              deductSessions +
              " 次），禁止撤销该笔续费，避免产生负数或覆盖后续消费"
          );
        }
        if (card.totalPurchased < deductSessions) {
          throw new StoreError("CONSISTENCY_ERROR", "累计购卡次数不满足撤销一致性规则，已阻止操作");
        }
        const before = card.balance;
        const after = before - deductSessions;
        const ts = nowIso();
        targetLog.revoked = true;
        targetLog.revokedByOpId = oid;
        targetLog.revokedAt = ts;
        targetLog.revokedBy = operator;

        card.balance = after;
        card.totalPurchased = card.totalPurchased - deductSessions;
        card.version += 1;
        card.updatedAt = ts;

        const log = {
          seq: this._state.nextSeq++,
          opId: oid,
          relatedOpId: targetOpId,
          memberId: mid,
          memberCode: card.memberCode,
          memberName: card.memberName,
          action: "REVOKE_RENEW",
          actionLabel: "误续费撤销",
          delta: -deductSessions,
          balanceBefore: before,
          balanceAfter: after,
          operator: operator,
          note: reason,
          revoked: false,
          createdAt: ts,
        };
        this._state.logs.unshift(log);
        return { card, log };
      });
    }

    getCard(memberId, actor) {
      if (actor) {
        return this.getMemberCardView(memberId, actor);
      }
      this._assertOwner(null);
      this._state = this._loadState();
      const c = this._state.cards[normalizeCode(memberId)];
      return c ? clone(c) : null;
    }

    getMemberCardView(memberId, actor) {
      const mid = normalizeCode(memberId);
      this._assertMemberSelfOrOwner(actor, mid);
      this._state = this._loadState();
      const c = this._state.cards[mid];
      if (!c) return null;
      return actor.role === ROLES.OWNER ? clone(c) : this._sanitizeCardForMember(c);
    }

    lookupMemberForBinding(identifier) {
      const clean = normalizeCode(identifier);
      if (!clean) {
        throw new StoreError("INVALID_ARGUMENT", "请输入办卡手机号或 8 位会员码");
      }
      this._state = this._loadState();
      const list = Object.keys(this._state.cards).map((k) => this._state.cards[k]);
      const digits = clean.replace(/\D/g, "");
      let matched = null;
      if (/^1\d{10}$/.test(digits)) {
        matched = list.find((c) => c.phonePrivate === digits) || null;
      } else if (/^\d{8}$/.test(digits)) {
        matched =
          list.find((c) => normalizeCode(c.memberId) === digits || normalizeCode(c.memberCode) === digits) || null;
      } else {
        throw new StoreError("INVALID_ARGUMENT", "请输入完整的 11 位办卡手机号或 8 位数字会员码");
      }
      if (!matched) {
        return null;
      }
      return this._sanitizeCardForMember(matched);
    }

    findByMemberCode(code, actor) {
      this._assertOwner(actor);
      const clean = normalizeCode(code);
      if (!clean) return null;
      this._state = this._loadState();
      const direct = this._state.cards[clean];
      if (direct) return clone(direct);
      const found = Object.keys(this._state.cards)
        .map((k) => this._state.cards[k])
        .find((c) => normalizeCode(c.memberCode) === clean);
      return found ? clone(found) : null;
    }

    searchMembers(query, actor) {
      this._assertOwner(actor);
      const all = this.listCards(actor);
      const clean = normalizeCode(query);
      if (!clean) {
        return { exact: null, matches: all, normalizedQuery: "" };
      }
      const qLower = clean.toLowerCase();
      const direct = all.find(
        (c) => normalizeCode(c.memberId) === clean || normalizeCode(c.memberCode) === clean
      );
      const matches = all.filter((c) => {
        const codeClean = normalizeCode(c.memberCode).toLowerCase();
        return (
          c.memberName.toLowerCase().includes(qLower) ||
          c.memberId.toLowerCase().includes(qLower) ||
          codeClean.includes(qLower) ||
          String(c.phoneMasked || "").includes(clean) ||
          String(c.phonePrivate || "").includes(clean)
        );
      });
      const exact = direct || (matches.length === 1 ? matches[0] : null);
      return { exact: exact ? clone(exact) : null, matches: clone(matches), normalizedQuery: clean };
    }

    listCards(actor) {
      this._assertOwner(actor);
      this._state = this._loadState();
      return Object.keys(this._state.cards)
        .map((k) => clone(this._state.cards[k]))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    }

    listLogs(memberId, actor) {
      this._assertOwner(actor);
      this._state = this._loadState();
      const mid = memberId ? normalizeCode(memberId) : "";
      const list = mid ? this._state.logs.filter((x) => x.memberId === mid) : this._state.logs;
      return clone(list);
    }

    _toLocalDateKey(iso) {
      if (!iso) return "";
      const d = new Date(iso);
      if (isNaN(d.getTime())) return "";
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return y + "-" + m + "-" + day;
    }

    queryLogs(filters, actor) {
      this._assertOwner(actor);
      this._state = this._loadState();
      const f = filters || {};
      const mid = f.memberId ? normalizeCode(f.memberId) : "";
      const action = f.action ? String(f.action).trim().toUpperCase() : "";
      const dateStr = f.date ? String(f.date).trim() : "";
      const dateRange = f.dateRange ? String(f.dateRange).trim().toLowerCase() : "";

      const now = new Date();
      const todayKey = this._toLocalDateKey(now.toISOString());
      const sevenDaysAgoMs = now.getTime() - 7 * 24 * 60 * 60 * 1000;

      const list = this._state.logs.filter((x) => {
        if (mid && x.memberId !== mid) return false;
        if (action && x.action !== action) return false;
        if (dateStr) {
          if (this._toLocalDateKey(x.createdAt) !== dateStr) return false;
        } else if (dateRange === "today") {
          if (this._toLocalDateKey(x.createdAt) !== todayKey) return false;
        } else if (dateRange === "7d") {
          const ts = new Date(x.createdAt).getTime();
          if (isNaN(ts) || ts < sevenDaysAgoMs) return false;
        }
        return true;
      });
      return clone(list);
    }

    listMemberLogs(memberId, actor) {
      const mid = normalizeCode(memberId);
      this._assertMemberSelfOrOwner(actor, mid);
      this._state = this._loadState();
      const list = this._state.logs.filter((x) => x.memberId === mid);
      return actor.role === ROLES.OWNER ? clone(list) : list.map((x) => this._sanitizeLogForMember(x));
    }

    getSummary(actor) {
      const cards = this.listCards(actor);
      const totalBalance = cards.reduce((s, c) => s + c.balance, 0);
      const lowBalanceCards = cards.filter((c) => c.balance <= LOW_BALANCE_THRESHOLD);
      const zeroBalanceCount = cards.filter((c) => c.balance === 0).length;
      const totalConsumed = cards.reduce((s, c) => s + c.totalConsumed, 0);
      return {
        memberCount: cards.length,
        totalRemainingSessions: totalBalance,
        totalConsumedSessions: totalConsumed,
        lowBalanceCount: lowBalanceCards.length,
        zeroBalanceCount: zeroBalanceCount,
        lowBalanceThreshold: LOW_BALANCE_THRESHOLD,
        totalLogCount: this._state.logs.length,
      };
    }

    resetAll(actor) {
      this._assertOwner(actor);
      this._state = this._emptyState();
      this._persist();
    }

    seedDemoDataIfEmpty() {
      this._state = this._loadState();
      if (Object.keys(this._state.cards).length > 0) return false;
      const owner = { role: ROLES.OWNER, operator: "主理人" };

      this.createCard({
        memberId: "80210001",
        memberName: "林微",
        phoneMasked: "138****1024",
        phonePrivate: "13800131024",
        opId: "20261102-001",
        operator: "主理人",
        note: "首次办理十次美发会员卡",
        actor: owner,
      });
      this.consume({ memberId: "80210001", opId: "20261120-002", operator: "主理人", note: "精剪造型", actor: owner });
      this.consume({ memberId: "80210001", opId: "20261203-003", operator: "主理人", note: "头皮舒缓护理", actor: owner });
      this.consume({ memberId: "80210001", opId: "20261221-004", operator: "主理人", note: "染后亮泽修护", actor: owner });

      this.createCard({
        memberId: "80210002",
        memberName: "陈舟",
        phoneMasked: "139****3088",
        phonePrivate: "13900133088",
        opId: "20261015-010",
        operator: "主理人",
        note: "首次办理十次美发会员卡",
        actor: owner,
      });
      for (let i = 1; i <= 9; i++) {
        this.consume({
          memberId: "80210002",
          opId: "20261100-02" + i,
          operator: "主理人",
          note: "日常洗剪造型",
          actor: owner,
        });
      }

      this.createCard({
        memberId: "80210003",
        memberName: "苏念",
        phoneMasked: "136****6620",
        phonePrivate: "13600136620",
        opId: "20260928-030",
        operator: "主理人",
        note: "首次办理十次美发会员卡",
        actor: owner,
      });
      for (let i = 1; i <= 10; i++) {
        this.consume({
          memberId: "80210003",
          opId: "20261000-03" + i,
          operator: "主理人",
          note: "常规洗剪护理",
          actor: owner,
        });
      }
      return true;
    }
  }

  return {
    HairCardStore,
    StoreError,
    createMemoryStorage,
    formatMemberCode,
    maskPhone,
    INITIAL_SESSIONS,
    RENEW_SESSIONS,
    CONSUME_SESSIONS,
    LOW_BALANCE_THRESHOLD,
    ROLES,
    STORAGE_KEY,
  };
});
