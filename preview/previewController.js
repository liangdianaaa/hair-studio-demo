/**
 * 美发工作室会员系统体验版 — 控制器、小程序式路由栈与表单校验模块
 * 兼容浏览器 <script> 与 Node.js CommonJS/ESM 单测，无外部依赖。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("../core/cardStore.js"));
  } else {
    root.HairPreviewController = factory(root.HairCardCore);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (core) {
  "use strict";

  const { HairCardStore, ROLES, LOW_BALANCE_THRESHOLD, RENEW_SESSIONS } = core;

  const PREVIEW_VERSION = "v2.1-mp-nav";
  const PREVIEW_VERSION_LABEL = "v2.1 · 独立页面路由导航版";
  const UI_STORAGE_KEY = "HAIR_STUDIO_PREVIEW_UI_V1";

  const ADMIN_TABS = Object.freeze([
    { id: "workbench", label: "工作台", sub: "核销", navTitle: "工作台 · 核销" },
    { id: "members", label: "会员管理", sub: "名册", navTitle: "会员管理" },
    { id: "logs", label: "流水账单", sub: "审计", navTitle: "流水账单" },
    { id: "stats", label: "门店统计", sub: "后台", navTitle: "门店统计" },
  ]);

  const ADMIN_SUBPAGES = Object.freeze({
    "create-member": { id: "create-member", navTitle: "新客办卡" },
    "member-detail": { id: "member-detail", navTitle: "会员详情" },
  });

  const VALID_TAB_IDS = ADMIN_TABS.map((t) => t.id);
  const VALID_SUBPAGE_IDS = Object.keys(ADMIN_SUBPAGES);

  function normalizeTabId(tabId) {
    return VALID_TAB_IDS.includes(tabId) ? tabId : "workbench";
  }

  function isValidSubpageId(pageId) {
    return VALID_SUBPAGE_IDS.includes(pageId);
  }

  function getTabMeta(tabId) {
    const id = normalizeTabId(tabId);
    return ADMIN_TABS.find((t) => t.id === id) || ADMIN_TABS[0];
  }

  function getSubpageMeta(pageId) {
    return ADMIN_SUBPAGES[pageId] || null;
  }

  function resolveInitialTab(viewMode, tabParam) {
    if (tabParam && VALID_TAB_IDS.includes(tabParam)) {
      return tabParam;
    }
    if (viewMode === "admin-create") return "members";
    if (viewMode === "admin-logs") return "logs";
    if (viewMode === "admin-private") return "stats";
    return "workbench";
  }

  /**
   * 解析初始完整路由（含一级 Tab 与独立子页面栈）
   */
  function resolveInitialRoute(viewMode, tabParam, pageParam, memberParam) {
    const baseTab = resolveInitialTab(viewMode, tabParam);
    const stack = [];

    if (pageParam && isValidSubpageId(pageParam)) {
      const params = {};
      if (pageParam === "member-detail" && memberParam) {
        params.memberId = memberParam;
      }
      stack.push({
        page: pageParam,
        params,
        from: { tab: baseTab, scrollTop: 0, lastMemberId: memberParam || "" },
      });
      return { activeTab: baseTab, navStack: stack };
    }

    if (viewMode === "admin-create") {
      stack.push({
        page: "create-member",
        params: {},
        from: { tab: "members", scrollTop: 0, lastMemberId: "" },
      });
    } else if (viewMode === "admin-selected") {
      stack.push({
        page: "member-detail",
        params: { memberId: memberParam || "80210001" },
        from: { tab: "workbench", scrollTop: 0, lastMemberId: memberParam || "80210001" },
      });
    } else if (viewMode === "admin-confirm") {
      stack.push({
        page: "member-detail",
        params: { memberId: memberParam || "80210001", presetAction: "confirm" },
        from: { tab: "workbench", scrollTop: 0, lastMemberId: memberParam || "80210001" },
      });
    } else if (viewMode === "admin-renew") {
      stack.push({
        page: "member-detail",
        params: { memberId: memberParam || "80210001", presetAction: "renew" },
        from: { tab: "workbench", scrollTop: 0, lastMemberId: memberParam || "80210001" },
      });
    } else if (viewMode === "admin-zero") {
      stack.push({
        page: "member-detail",
        params: { memberId: memberParam || "80210003" },
        from: { tab: "workbench", scrollTop: 0, lastMemberId: memberParam || "80210003" },
      });
    } else if (viewMode === "admin-result") {
      stack.push({
        page: "member-detail",
        params: { memberId: memberParam || "80210001", presetAction: "result" },
        from: { tab: "workbench", scrollTop: 0, lastMemberId: memberParam || "80210001" },
      });
    }

    return { activeTab: baseTab, navStack: stack };
  }

  /**
   * 新客办卡表单校验（用于输入项附近即时展示清晰中文提示）
   * 规则：
   * 1. 姓名必填
   * 2. 手机号必填且必须为 11 位有效手机号（1 开头 11 位数字）
   * 3. 拦截重复手机号（一人一卡）
   * 4. 拦截重复姓名（防止同客重复办卡）
   */
  function validateCreateCardForm(input, existingCards) {
    const data = input || {};
    const cards = Array.isArray(existingCards) ? existingCards : [];
    const name = String(data.memberName == null ? "" : data.memberName).trim();
    const rawPhone = String(data.phonePrivate == null ? "" : data.phonePrivate).trim();
    const phoneDigits = rawPhone.replace(/\D/g, "");

    const errors = {
      name: "",
      phone: "",
      form: "",
    };

    if (!name) {
      errors.name = "请填写会员姓名（必填）";
    }

    if (!rawPhone) {
      errors.phone = "请填写 11 位手机号（必填）";
    } else if (!/^1\d{10}$/.test(phoneDigits) || rawPhone !== phoneDigits) {
      errors.phone = "手机号必须为 11 位有效数字（以 1 开头）";
    }

    if (!errors.phone) {
      const dupPhone = cards.find((c) => String(c.phonePrivate || "") === phoneDigits);
      if (dupPhone) {
        errors.phone = `该手机号已被会员「${dupPhone.memberName}」（${dupPhone.memberCode}）绑定，不可重复办卡`;
        errors.form = `一人一卡拦截：手机号 ${phoneDigits} 已绑定现有会员，请勿重复办卡`;
      }
    }

    if (!errors.name) {
      const dupName = cards.find((c) => String(c.memberName || "").trim() === name);
      if (dupName && !errors.form) {
        errors.name = `已存在同名会员「${dupName.memberName}」（${dupName.memberCode}），请勿重复办卡`;
        errors.form = `重复会员拦截：系统已有会员「${dupName.memberName}」（${dupName.memberCode}），请先在会员列表核实`;
      }
    }

    const valid = !errors.name && !errors.phone && !errors.form;
    return {
      valid,
      cleaned: {
        memberName: name,
        phonePrivate: phoneDigits,
      },
      errors,
    };
  }

  /**
   * 体验版状态控制器：统一管理共享 storage 读写、小程序式路由栈（一级 Tab + 独立子页面与返回历史）、
   * 办卡校验、核销/续费/撤销与重置确认
   */
  class PreviewAppController {
    constructor(options) {
      const opts = options || {};
      this.storage = opts.storage || undefined;
      this.store = new HairCardStore({
        strictAuth: true,
        storage: this.storage,
        storageKey: opts.storageKey,
      });
      this.store.seedDemoDataIfEmpty();
      this.ownerActor = { role: ROLES.OWNER, operator: "主理人" };

      const initial = resolveInitialRoute(
        opts.viewMode || "dual",
        opts.tabParam || "",
        opts.pageParam || "",
        opts.memberParam || ""
      );
      this.activeTab = initial.activeTab;
      this.navStack = initial.navStack;
      this.tabScrollPositions = {
        workbench: 0,
        members: 0,
        logs: 0,
        stats: 0,
      };
      this.lastFocusedMemberByTab = {
        workbench: "",
        members: "",
        logs: "",
        stats: "",
      };
      this.pendingResetConfirm = false;
      this.createErrors = { name: "", phone: "", form: "" };
    }

    /**
     * 一级 Tab 切换（模拟 wx.switchTab：清空子页面栈并完整切换到目标 Tab）
     */
    switchTab(tabId) {
      this.activeTab = normalizeTabId(tabId);
      this.navStack = [];
      return getTabMeta(this.activeTab);
    }

    /**
     * 进入独立子页面（模拟 wx.navigateTo：记录来源页与滚动/选中状态并压栈）
     */
    navigateTo(pageId, params, fromState) {
      if (!isValidSubpageId(pageId)) {
        return null;
      }
      const src = fromState || {};
      const fromTab = normalizeTabId(src.tab || this.activeTab);
      const scrollTop = Number(src.scrollTop || 0);
      if (this.navStack.length === 0) {
        this.tabScrollPositions[fromTab] = scrollTop;
        if (src.lastMemberId) {
          this.lastFocusedMemberByTab[fromTab] = String(src.lastMemberId);
        }
      }
      const entry = {
        page: pageId,
        params: Object.assign({}, params || {}),
        from: {
          tab: fromTab,
          scrollTop,
          lastMemberId: src.lastMemberId ? String(src.lastMemberId) : "",
        },
      };
      this.navStack.push(entry);
      return this.getCurrentRoute();
    }

    /**
     * 替换当前子页面（模拟 wx.redirectTo，例如办卡完成后直接进入该会员详情，返回时仍回到办卡前的列表页）
     */
    redirectTo(pageId, params) {
      if (!isValidSubpageId(pageId)) {
        return null;
      }
      const prev = this.navStack.length > 0 ? this.navStack.pop() : null;
      const from = prev
        ? prev.from
        : {
            tab: this.activeTab,
            scrollTop: this.tabScrollPositions[this.activeTab] || 0,
            lastMemberId: "",
          };
      const entry = {
        page: pageId,
        params: Object.assign({}, params || {}),
        from,
      };
      this.navStack.push(entry);
      return this.getCurrentRoute();
    }

    /**
     * 返回上一页（模拟 wx.navigateBack：弹出当前子页并恢复上一页及滚动/选中状态）
     */
    navigateBack() {
      if (this.navStack.length === 0) {
        return {
          didPop: false,
          popped: null,
          restoredState: null,
          route: this.getCurrentRoute(),
        };
      }
      const popped = this.navStack.pop();
      let restoredState = null;
      if (this.navStack.length === 0 && popped && popped.from) {
        this.activeTab = normalizeTabId(popped.from.tab);
        restoredState = {
          tab: this.activeTab,
          scrollTop: Number(popped.from.scrollTop || this.tabScrollPositions[this.activeTab] || 0),
          lastMemberId: popped.from.lastMemberId || this.lastFocusedMemberByTab[this.activeTab] || "",
        };
      }
      return {
        didPop: true,
        popped,
        restoredState,
        route: this.getCurrentRoute(),
      };
    }

    /**
     * 获取当前激活路由信息（供 UI 渲染唯一可见页面与顶部导航栏）
     */
    getCurrentRoute() {
      if (this.navStack.length > 0) {
        const top = this.navStack[this.navStack.length - 1];
        const meta = getSubpageMeta(top.page);
        let navTitle = meta ? meta.navTitle : "详情";
        if (top.page === "member-detail" && top.params && top.params.memberId) {
          try {
            const card = this.store.getMemberCardView(top.params.memberId, this.ownerActor);
            if (card) {
              navTitle = `会员详情 · ${card.memberName}`;
            }
          } catch (_) {}
        }
        return {
          type: "subpage",
          id: top.page,
          params: Object.assign({}, top.params),
          from: Object.assign({}, top.from),
          canGoBack: true,
          showTabbar: false,
          navTitle,
          stackDepth: this.navStack.length,
        };
      }
      const tabMeta = getTabMeta(this.activeTab);
      return {
        type: "tab",
        id: this.activeTab,
        params: {},
        from: null,
        canGoBack: false,
        showTabbar: true,
        navTitle: tabMeta.navTitle,
        stackDepth: 0,
      };
    }

    getActiveTabMeta() {
      return getTabMeta(this.activeTab);
    }

    validateCreateForm(input) {
      const cards = this.store.listCards(this.ownerActor);
      const result = validateCreateCardForm(input, cards);
      this.createErrors = result.errors;
      return result;
    }

    createMember(input, opId) {
      const validation = this.validateCreateForm(input);
      if (!validation.valid) {
        return {
          ok: false,
          errors: validation.errors,
        };
      }
      try {
        const res = this.store.createCard({
          memberName: validation.cleaned.memberName,
          phonePrivate: validation.cleaned.phonePrivate,
          opId: opId || `办卡-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          operator: "主理人",
          actor: this.ownerActor,
        });
        this.createErrors = { name: "", phone: "", form: "" };
        return {
          ok: true,
          card: res.card,
          log: res.log,
          errors: { name: "", phone: "", form: "" },
        };
      } catch (err) {
        const msg = err && err.message ? err.message : "办卡失败，请重试";
        const errors = { name: "", phone: "", form: msg };
        if (err && err.code === "INVALID_PHONE") {
          errors.phone = msg;
        } else if (err && (err.code === "DUPLICATE_MEMBER" || err.code === "CARD_ALREADY_EXISTS")) {
          errors.form = msg;
        }
        this.createErrors = errors;
        return { ok: false, errors, error: err };
      }
    }

    consumeMember(memberId, opId, expectedVersion) {
      return this.store.consume({
        memberId,
        opId: opId || `核销-${memberId}-${Date.now()}`,
        expectedVersion,
        operator: "主理人",
        note: "到店美发服务核销 1 次",
        actor: this.ownerActor,
      });
    }

    renewMember(memberId, opId, expectedVersion) {
      return this.store.renew({
        memberId,
        opId: opId || `续费-${memberId}-${Date.now()}`,
        expectedVersion,
        operator: "主理人",
        note: `次卡续费累加 ${RENEW_SESSIONS} 次`,
        actor: this.ownerActor,
      });
    }

    revokeConsume(memberId, targetOpId, opId, expectedVersion) {
      return this.store.revokeConsume({
        memberId,
        targetOpId,
        opId: opId || `撤销-${targetOpId}-${Date.now()}`,
        expectedVersion,
        operator: "主理人",
        reason: "误扣核销撤销退回 1 次",
        actor: this.ownerActor,
      });
    }

    revokeRenew(memberId, targetOpId, opId, expectedVersion) {
      return this.store.revokeRenew({
        memberId,
        targetOpId,
        opId: opId || `撤续-${targetOpId}-${Date.now()}`,
        expectedVersion,
        operator: "主理人",
        reason: `误续费撤销扣回 ${RENEW_SESSIONS} 次`,
        actor: this.ownerActor,
      });
    }

    requestResetDemo() {
      this.pendingResetConfirm = true;
      return true;
    }

    cancelResetDemo() {
      this.pendingResetConfirm = false;
      return false;
    }

    confirmResetDemo() {
      if (!this.pendingResetConfirm) {
        return { ok: false, reason: "CONFIRM_REQUIRED" };
      }
      this.store.resetAll(this.ownerActor);
      this.store.seedDemoDataIfEmpty();
      this.pendingResetConfirm = false;
      this.createErrors = { name: "", phone: "", form: "" };
      this.navStack = [];
      return {
        ok: true,
        summary: this.store.getSummary(this.ownerActor),
        cards: this.store.listCards(this.ownerActor),
      };
    }

    getOverviewSnapshot() {
      const cards = this.store.listCards(this.ownerActor);
      const summary = this.store.getSummary(this.ownerActor);
      const recentLogs = this.store.listLogs("", this.ownerActor).slice(0, 10);
      return { cards, summary, recentLogs, lowBalanceThreshold: LOW_BALANCE_THRESHOLD };
    }

    getMemberClientView(memberId) {
      const actor = { role: ROLES.MEMBER, memberId };
      const card = this.store.getMemberCardView(memberId, actor);
      const logs = card ? this.store.listMemberLogs(memberId, actor) : [];
      return { card, logs };
    }
  }

  return {
    PREVIEW_VERSION,
    PREVIEW_VERSION_LABEL,
    ADMIN_TABS,
    ADMIN_SUBPAGES,
    UI_STORAGE_KEY,
    normalizeTabId,
    isValidSubpageId,
    getTabMeta,
    getSubpageMeta,
    resolveInitialTab,
    resolveInitialRoute,
    validateCreateCardForm,
    PreviewAppController,
  };
});
