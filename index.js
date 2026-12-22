const { Plugin, Setting, showMessage, getAllEditor, openTab, Constants, Menu } = require("siyuan");

/*
 * 关联信息面板
 * 一个侧栏 = 一次查询 × 一个视图。
 * 查询只产出 rows，视图只消费 rows，两者正交；换视图不重查，换查询不重置视图。
 */

const API = {
    sql: "/api/query/sql",
    getFile: "/api/file/getFile",
    putFile: "/api/file/putFile",
};

const CFG_PATH = "/data/storage/petal/siyuan-link-panel/config.json";
const DEBUG_PATH = "/temp/siyuan-link-panel/debug.log";
const CFG_SCHEMA = 2;

const DEFAULT_CFG = {
    schema: CFG_SCHEMA,
    // 单次最多展示的命中块数
    cap: 100,
    // 每个文档最多展开几条引用块
    ctxCap: 3,
    // 是否展示引用块上下文
    showCtx: true,
    // 自定义 SQL（支持 {{id}} 等变量）
    sql: "select id as id, root_id as docId, type, content, updated\nfrom blocks\nwhere root_id = '{{id}}'\nlimit 30",
    // 每个文档记住的界面状态：{query, view, filter}
    state: {},
};

const QUERIES = [
    { id: "backlink", label: "反链" },
    { id: "mention", label: "提及" },
    { id: "sql", label: "SQL" },
];

const VIEWS = [
    {
        id: "list",
        label: "列表",
        icon: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>`,
    },
    {
        id: "table",
        label: "表格",
        icon: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M9.5 9.5V19.5M15 9.5V19.5"/></svg>`,
    },
    {
        id: "board",
        label: "看板",
        icon: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="4.5" width="5" height="15" rx="1.5"/><rect x="9.5" y="4.5" width="5" height="10" rx="1.5"/><rect x="15.5" y="4.5" width="5" height="13" rx="1.5"/></svg>`,
    },
];

async function post(url, body) {
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
    });
    const json = await res.json();
    if (json.code !== 0) {
        throw new Error(`${url} -> code=${json.code} msg=${json.msg}`);
    }
    return json.data;
}

/** SQL 字面量转义，变量替换统一走这里 */
function quote(value) {
    return String(value == null ? "" : value).replace(/'/g, "''");
}

class LinkPanel extends Plugin {
    async onload() {
        this.logs = [];
        this.currentDoc = null;
        this.rows = [];
        this.rowsKey = "";
        this.queryToken = 0;
        this.timer = 0;
        this.expanded = new Set();
        this.docs = new Map();
        this.loading = false;

        const saved = await this.readCfg();
        this.cfg = Object.assign({}, DEFAULT_CFG, saved || {});
        if (!this.cfg.state || typeof this.cfg.state !== "object") {
            this.cfg.state = {};
        }
        if (!saved || saved.schema !== CFG_SCHEMA) {
            this.cfg.schema = CFG_SCHEMA;
            await this.persistCfg();
        }
        this.log("cfg-loaded", { cap: this.cfg.cap, schema: this.cfg.schema });
        await this.loadI18n();

        this.setupEventBus();
        this.setupDock();
        this.setupSetting();
        await this.flushLog();
    }

    onunload() {
        clearTimeout(this.timer);
        clearTimeout(this.stateTimer);
        clearTimeout(this.logTimer);
    }

    errText(err) {
        return String(err) + (err && err.stack ? "\n" + err.stack : "");
    }

    /* ---------- 配置 ---------- */

    async readCfg() {
        try {
            const res = await fetch(API.getFile, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: CFG_PATH }),
            });
            if (!res.ok) {
                return null;
            }
            const text = await res.text();
            if (!text) {
                return null;
            }
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed.code === "number" && parsed.code !== 0) {
                return null;
            }
            return parsed;
        } catch (err) {
            this.log("readCfg-failed", String(err));
            return null;
        }
    }

    async persistCfg() {
        try {
            // 只保留最近 50 个文档的界面状态，防止配置无限膨胀
            const keys = Object.keys(this.cfg.state || {});
            if (keys.length > 50) {
                const kept = {};
                keys.slice(-50).forEach((k) => (kept[k] = this.cfg.state[k]));
                this.cfg.state = kept;
            }
            const form = new FormData();
            form.append("path", CFG_PATH);
            form.append("isDir", "false");
            form.append("file", new File([JSON.stringify(this.cfg, null, 2)], "config.json"));
            const appId = window.siyuan && window.siyuan.ws && window.siyuan.ws.app ? window.siyuan.ws.app.appId : "";
            if (appId) {
                form.append("app", appId);
            }
            await fetch(API.putFile, { method: "POST", body: form });
        } catch (err) {
            this.log("persistCfg-failed", this.errText(err));
        }
    }

    /* ---------- i18n ---------- */

    async loadI18n() {
        try {
            const lang = (window.siyuan && window.siyuan.config && window.siyuan.config.lang) || "zh_CN";
            const res = await fetch(`/plugins/siyuan-link-panel/i18n/${lang}.json`);
            if (res.ok) {
                this.i18n = await res.json();
            }
        } catch (err) {
            this.log("loadI18n-failed", String(err));
        }
    }

    text(key, fallback, values) {
        let out = (this.i18n && this.i18n[key]) || fallback || key;
        if (values) {
            Object.keys(values).forEach((k) => {
                out = out.replace(new RegExp(`\\{${k}\\}`, "g"), String(values[k]));
            });
        }
        return out;
    }

    /* ---------- 界面状态（按文档记忆） ---------- */

    state() {
        const id = this.currentDoc ? this.currentDoc.id : "default";
        const saved = this.cfg.state[id] || {};
        return {
            query: QUERIES.some((q) => q.id === saved.query) ? saved.query : "backlink",
            view: VIEWS.some((v) => v.id === saved.view) ? saved.view : "list",
            filter: saved.filter || "",
        };
    }

    saveState(patch) {
        if (!this.currentDoc) {
            return;
        }
        const id = this.currentDoc.id;
        this.cfg.state[id] = Object.assign(this.state(), patch);
        this.persistCfg().catch(() => {});
    }

    /** 输入类状态先进内存，落盘攒一下再做，避免每个按键都写配置 */
    saveStateSoon(patch) {
        if (!this.currentDoc) {
            return;
        }
        const id = this.currentDoc.id;
        this.cfg.state[id] = Object.assign(this.state(), patch);
        clearTimeout(this.stateTimer);
        this.stateTimer = setTimeout(() => this.persistCfg().catch(() => {}), 400);
    }

    /* ---------- 侧栏 ---------- */

    setupDock() {
        this.addDock({
            type: "linkPanelDock",
            config: {
                position: "RightBottom",
                size: { width: 360, height: 0 },
                icon: "iconLink",
                title: this.text("dockTitle", "关联信息"),
            },
            data: { text: this.text("dockTitle", "关联信息") },
            init: (dock) => {
                this.dock = dock;
                this.mountPanel(dock.element);
            },
        });
    }

    mountPanel(el) {
        const tabs = QUERIES.map((q) => `<div class="lp-tab" data-q="${q.id}">${q.label}</div>`).join("");
        const views = VIEWS.map((v) => `<button class="lp-view" data-v="${v.id}" title="${v.label}">${v.icon}</button>`).join("");
        el.innerHTML = `
<div class="lp-root">
  <div class="lp-tabs"><div class="lp-tab-group">${tabs}</div><span class="lp-entity"></span></div>
  <div class="lp-tools">
    <div class="lp-views">${views}</div>
    <input class="b3-text-field b3-text-field--small lp-filter" placeholder="${this.text("filterPlaceholder", "过滤")}" />
    <button class="lp-icon-btn" data-act="refresh" title="${this.text("refreshTitle", "重新查询")}">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v4.5h-4.5"/></svg>
    </button>
  </div>
  <div class="lp-body"></div>
  <div class="lp-foot">—</div>
</div>`;

        this.rootEl = el.querySelector(".lp-root");
        this.bodyEl = el.querySelector(".lp-body");
        this.footEl = el.querySelector(".lp-foot");
        this.entityEl = el.querySelector(".lp-entity");
        this.filterEl = el.querySelector(".lp-filter");
        this.tabEls = Array.from(el.querySelectorAll(".lp-tab"));
        this.viewEls = Array.from(el.querySelectorAll(".lp-view"));

        this.tabEls.forEach((tab) => {
            tab.addEventListener("click", () => this.switchQuery(tab.dataset.q));
        });
        this.viewEls.forEach((btn) => {
            btn.addEventListener("click", () => this.switchView(btn.dataset.v));
        });
        el.querySelector('[data-act="refresh"]').addEventListener("click", () => this.refresh("manual", true));
        this.filterEl.addEventListener("input", () => {
            this.saveStateSoon({ filter: this.filterEl.value.trim() });
            this.render();
            this.updateFoot();
        });

        this.syncUI();
        this.syncCurrentDoc();
        this.refresh("panel-init", true);
    }

    /** 顶部两行的选中态与实体名，只改 class/文本，不重建 DOM */
    syncUI() {
        if (!this.rootEl) {
            return;
        }
        const st = this.state();
        this.tabEls.forEach((t) => t.classList.toggle("lp-tab--active", t.dataset.q === st.query));
        this.viewEls.forEach((v) => v.classList.toggle("lp-view--active", v.dataset.v === st.view));
        if (this.filterEl && this.filterEl.value !== st.filter) {
            this.filterEl.value = st.filter;
        }
        const doc = this.currentDoc;
        if (this.entityEl) {
            this.entityEl.textContent = doc ? doc.title || doc.hpath || doc.id : this.text("unknownDoc", "未识别当前文档");
            this.entityEl.title = doc ? doc.hpath || doc.title || doc.id : "";
        }
    }

    async switchQuery(query) {
        const st = this.state();
        if (st.query === query) {
            return;
        }
        this.saveState({ query });
        this.syncUI();
        await this.refresh("query-changed", true);
    }

    switchView(view) {
        const st = this.state();
        if (st.view === view) {
            return;
        }
        // 换视图只重绘，不重新查询
        this.saveState({ view });
        this.syncUI();
        this.render();
    }

    /* ---------- 数据层：所有查询都是 SQL ---------- */

    /** 查询模板：内置查询和自定义 SQL 走完全相同的执行路径 */
    queryTpl(id) {
        const tpls = {
            backlink: `select distinct b.id as id, r.root_id as docId, b.type as type, b.content as content, b.updated as updated, d.content as title, d.hpath as hpath
from refs r
left join blocks b on b.id = r.block_id
left join blocks d on d.id = r.root_id
where r.def_block_root_id = '{{id}}' and r.root_id <> '{{id}}'
order by b.updated desc`,
            mention: `select b.id as id, b.root_id as docId, b.type as type, b.content as content, b.updated as updated, d.content as title, d.hpath as hpath
from blocks b
left join blocks d on d.id = b.root_id
where b.tag like '%#{{tag}}#%' and b.type <> 'd' and b.root_id <> '{{id}}'
order by b.updated desc`,
            sql: this.cfg.sql || "",
        };
        return tpls[id] || "";
    }

    /** 文档标题去掉 # 后作为标签名 */
    tagName(doc) {
        return String((doc && doc.title) || "").trim().replace(/^#+|#+$/g, "");
    }

    async runQuery(doc) {
        const q = this.state().query;
        const tpl = this.queryTpl(q);
        if (!tpl.trim()) {
            return { rows: [], note: this.text("sqlEmpty", "还没有配置自定义 SQL") };
        }
        if (q === "mention" && !this.tagName(doc)) {
            return { rows: [], note: this.text("mentionNoName", "当前文档没有可用作标签的标题") };
        }
        const result = await this.runSql(tpl, doc, q);
        if (q === "mention" && !result.rows.length) {
            result.note = this.text("mentionNoTag", "当前文档没有同名标签");
        }
        return result;
    }

    /** 唯一的 SQL 执行入口：变量替换 → 只读校验 → 自动 limit → 归一化为 rows */
    async runSql(tpl, doc, source) {
        const cap = Math.max(1, Number(this.cfg.cap) || DEFAULT_CFG.cap);
        // {{notebook}} 需要当前文档所属笔记本，缺失时补查一次
        if (!doc.box) {
            const box = (await post(API.sql, {
                stmt: `select box from blocks where id = '${quote(doc.id)}' limit 1`,
            })) || [];
            doc.box = box.length ? box[0].box : "";
        }
        const vars = {
            id: doc.id,
            block: doc.id,
            title: doc.title || "",
            tag: this.tagName(doc),
            hpath: doc.hpath || "",
            notebook: doc.box || "",
            today: new Date().toISOString().slice(0, 10),
            now: new Date().toISOString(),
        };
        let stmt = tpl.replace(/\{\{(\w+)\}\}/g, (all, key) => (key in vars ? quote(vars[key]) : all)).trim();
        if (!/^select\b/i.test(stmt)) {
            return { rows: [], note: this.text("sqlReadonly", "只允许 select 查询") };
        }
        if (!/\blimit\b/i.test(stmt)) {
            stmt += ` limit ${cap}`;
        }
        const data = (await post(API.sql, { stmt })) || [];
        return { rows: await this.normalizeRows(data, source, doc), truncated: data.length >= cap };
    }

    /** 查询结果统一成 rows：标题/路径缺失时按 docId 兜底补查 */
    async normalizeRows(data, source, doc) {
        const meta = await this.docsMeta(data.map((r) => r.docId || r.root_id || r.rootId));
        return data.map((r) => {
            const docId = r.docId || r.root_id || r.rootId || "";
            const id = r.id || r.block_id || r.blockId || docId;
            const m = meta.get(docId) || {};
            const title = r.title || m.title || "";
            const hpath = r.hpath || m.hpath || "";
            const text = r.content || r.text || "";
            return {
                blockId: id,
                docId,
                title: title || hpath || docId || text,
                hpath,
                text,
                type: r.type || "",
                updated: r.updated || "",
                source,
                group: title || hpath || docId || this.text("sqlGroup", "结果"),
                raw: r,
                isCurrent: !!(doc && docId === doc.id),
            };
        });
    }

    /** 文档元信息缓存（标题/路径），只在 SQL 没带 title/hpath 时兜底 */
    async docsMeta(docIds) {
        const ids = Array.from(new Set((docIds || []).filter(Boolean)));
        const missing = ids.filter((id) => !this.docs.has(id));
        if (missing.length) {
            const list = missing.map((id) => `'${quote(id)}'`).join(",");
            const rows = (await post(API.sql, {
                stmt: `select id, content, hpath from blocks where id in (${list}) and type = 'd'`,
            })) || [];
            rows.forEach((r) => this.docs.set(r.id, { title: r.content || "", hpath: r.hpath || "" }));
        }
        const map = new Map();
        ids.forEach((id) => {
            if (this.docs.has(id)) {
                map.set(id, this.docs.get(id));
            }
        });
        return map;
    }

    /** 当前文档的标题/路径，切换文档时补查一次 */
    async loadDocMeta(doc) {
        if (doc.metaFor === doc.id) {
            return;
        }
        try {
            const rows = (await post(API.sql, {
                stmt: `select content, hpath from blocks where id = '${quote(doc.id)}' and type = 'd' limit 1`,
            })) || [];
            if (rows.length) {
                doc.title = rows[0].content || doc.title;
                doc.hpath = rows[0].hpath || "";
                doc.metaFor = doc.id;
            }
        } catch (err) {
            this.log("loadDocMeta-failed", String(err));
        }
    }

    /* ---------- 刷新与渲染 ---------- */

    scheduleRefresh(reason) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.refresh(reason, true), 120);
    }

    async refresh(reason, force) {
        if (!this.bodyEl) {
            return;
        }
        const doc = this.currentDoc;
        if (!doc) {
            this.rows = [];
            this.rowsKey = "";
            this.bodyEl.innerHTML = `<div class="lp-tip">${this.text("unknownDoc", "未识别当前文档")}</div>`;
            this.setFoot("—");
            this.syncUI();
            return;
        }
        const token = ++this.queryToken;
        this.loading = true;
        if (!this.rows.length) {
            this.bodyEl.innerHTML = `<div class="lp-tip">${this.text("querying", "正在查询…")}</div>`;
        }
        const started = Date.now();
        try {
            await this.loadDocMeta(doc);
            this.syncUI();
            const result = await this.runQuery(doc);
            if (token !== this.queryToken) {
                return;
            }
            this.rows = result.rows || [];
            this.note = result.note || "";
            this.truncated = !!result.truncated;
            const key = `${this.state().query}|${this.rows.length}|${this.rows.map((r) => r.blockId + ":" + (r.updated || "")).join(",")}`;
            this.loading = false;
            if (force || key !== this.rowsKey) {
                this.render();
                this.rowsKey = key;
            }
            this.updateFoot(started);
            this.log("refresh", { reason, query: this.state().query, rows: this.rows.length, ms: Date.now() - started });
            this.flushLogSoon();
        } catch (err) {
            if (token !== this.queryToken) {
                return;
            }
            this.loading = false;
            this.log("refresh-failed", this.errText(err));
            this.flushLogSoon();
            this.bodyEl.innerHTML = `<div class="lp-tip lp-error">${this.text("queryFailed", "查询失败：")}${String(err)}</div>`;
            this.rowsKey = "";
            this.setFoot(this.text("queryFailedFoot", "查询失败"));
        }
    }

    updateFoot(started) {
        const st = this.state();
        const shown = this.filtered().length;
        const total = this.rows.length;
        if (!total) {
            this.setFoot(this.note || this.text("noResult", "没有结果"));
            return;
        }
        const parts = [];
        parts.push(this.filtered().length !== total && st.filter
            ? this.text("footFiltered", "匹配 {shown} / 共 {total}", { shown, total })
            : this.text("footTotal", "共 {total} 条", { total }));
        if (this.truncated) {
            parts.push(this.text("footCapped", "已达上限"));
        }
        if (started) {
            parts.push(`${Date.now() - started}ms`);
        }
        this.setFoot(parts.join(" · "));
    }

    filtered() {
        const q = (this.state().filter || "").toLowerCase();
        if (!q) {
            return this.rows;
        }
        return this.rows.filter((r) =>
            (r.title || "").toLowerCase().includes(q)
            || (r.hpath || "").toLowerCase().includes(q)
            || (r.text || "").toLowerCase().includes(q));
    }

    /** 唯一的渲染入口：只认 rows，只认视图 id */
    render() {
        if (!this.bodyEl) {
            return;
        }
        const rows = this.filtered();
        const st = this.state();
        if (!rows.length) {
            const msg = st.filter && this.rows.length
                ? this.text("noMatch", "没有匹配的条目")
                : this.note || this.text("noResult", "没有结果");
            this.bodyEl.innerHTML = `<div class="lp-tip">${msg}</div>`;
            return;
        }
        this.bodyEl.innerHTML = "";
        if (st.view === "table") {
            this.renderTable(rows);
        } else if (st.view === "board") {
            this.renderBoard(rows);
        } else {
            this.renderList(rows);
        }
    }

    /* ---------- 视图 1：列表（按文档分组，可折叠） ---------- */

    renderList(rows) {
        const groups = new Map();
        rows.forEach((r) => {
            if (!groups.has(r.group)) {
                groups.set(r.group, []);
            }
            groups.get(r.group).push(r);
        });
        const sorted = Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length);
        const list = document.createElement("div");
        list.className = "lp-list";
        sorted.forEach(([title, items]) => {
            list.appendChild(this.renderGroup(title, items));
        });
        this.bodyEl.appendChild(list);
    }

    renderGroup(title, items) {
        const key = items[0].docId || title;
        const wrap = document.createElement("div");
        wrap.className = "lp-group";
        const head = document.createElement("div");
        head.className = "lp-item b3-list-item b3-list-item--narrow";
        head.title = items[0].hpath || title;
        head.innerHTML = `
<span class="lp-toggle b3-list-item__graphic"><svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 6l6 6-6 6"/></svg></span>
<span class="lp-item__text b3-list-item__text"></span>
<span class="lp-item__count b3-list-item__meta"></span>`;
        head.querySelector(".lp-item__text").textContent = title;
        head.querySelector(".lp-item__count").textContent = String(items.length);
        // 箭头只管折叠，点标题打开文档（Ctrl/⌘ 右侧分屏）
        head.addEventListener("click", (event) => {
            if (event.target.closest(".lp-toggle")) {
                this.toggleGroup(key, wrap);
                return;
            }
            if (items[0] && items[0].docId) {
                this.openDoc(items[0].docId, event.ctrlKey || event.metaKey);
            }
        });
        head.addEventListener("contextmenu", (event) => this.docMenu(items[0], event));
        wrap.appendChild(head);

        const box = document.createElement("div");
        box.className = "lp-children";
        if (this.expanded.has(key)) {
            wrap.querySelector(".lp-toggle").classList.add("lp-toggle--open");
            this.fillChildren(box, items);
        } else {
            box.classList.add("fn__none");
        }
        wrap.appendChild(box);
        return wrap;
    }

    toggleGroup(key, wrap) {
        const box = wrap.querySelector(".lp-children");
        const toggle = wrap.querySelector(".lp-toggle");
        const open = this.expanded.has(key);
        if (open) {
            this.expanded.delete(key);
        } else {
            this.expanded.add(key);
        }
        box.classList.toggle("fn__none", open);
        toggle.classList.toggle("lp-toggle--open", !open);
        if (!open) {
            this.fillChildren(box, this.expandedItems(key, wrap));
        }
    }

    expandedItems(key, wrap) {
        const rows = this.filtered();
        return rows.filter((r) => (r.docId || r.group) === key);
    }

    fillChildren(box, items) {
        box.innerHTML = "";
        const cap = Math.max(1, Number(this.cfg.ctxCap) || DEFAULT_CFG.ctxCap);
        const limit = this.cfg.showCtx ? cap : 0;
        items.slice(0, limit).forEach((r) => {
            const el = document.createElement("div");
            el.className = "lp-child b3-list-item b3-list-item--narrow";
            el.title = r.hpath || r.text || r.blockId;
            const text = document.createElement("span");
            text.className = "lp-child__text b3-list-item__text";
            text.textContent = this.snippet(r.text) || r.blockId;
            el.appendChild(text);
            el.addEventListener("click", (event) => this.openRow(r, event.ctrlKey || event.metaKey));
            el.addEventListener("contextmenu", (event) => this.rowMenu(r, event));
            box.appendChild(el);
        });
        if (!limit) {
            const empty = document.createElement("div");
            empty.className = "lp-child lp-child--muted";
            empty.textContent = this.text("showCtxOff", "已关闭上下文，点击分组标题打开文档");
            box.appendChild(empty);
        } else if (items.length > limit) {
            const more = document.createElement("div");
            more.className = "lp-child lp-child--muted";
            more.textContent = this.text("moreCtx", "还有 {count} 条…", { count: items.length - limit });
            box.appendChild(more);
        }
    }

    /* ---------- 视图 2：表格 ---------- */

    renderTable(rows) {
        const wrap = document.createElement("div");
        wrap.className = "lp-table-wrap";
        const table = document.createElement("table");
        table.className = "lp-table";
        const thead = document.createElement("thead");
        const tr = document.createElement("tr");
        ["title", "path", "time"].forEach((k) => {
            const th = document.createElement("th");
            th.textContent = k === "title"
                ? this.text("colTitle", "标题")
                : k === "path" ? this.text("colPath", "位置") : this.text("colTime", "更新");
            th.dataset.k = k;
            tr.appendChild(th);
        });
        thead.appendChild(tr);
        table.appendChild(thead);

        const tbody = document.createElement("tbody");
        rows.forEach((r) => {
            const line = document.createElement("tr");
            const td1 = document.createElement("td");
            td1.className = "lp-table__main";
            td1.textContent = r.text ? this.snippet(r.text, 40) : r.title;
            td1.title = r.text || r.title;
            const td2 = document.createElement("td");
            td2.className = "lp-table__dim";
            td2.textContent = this.shortPath(r.hpath || r.title);
            td2.title = r.hpath || r.title;
            const td3 = document.createElement("td");
            td3.className = "lp-table__dim";
            td3.textContent = this.fmtTime(r.updated);
            line.appendChild(td1);
            line.appendChild(td2);
            line.appendChild(td3);
            line.addEventListener("click", (event) => this.openRow(r, event.ctrlKey || event.metaKey));
            line.addEventListener("contextmenu", (event) => this.rowMenu(r, event));
            tbody.appendChild(line);
        });
        table.appendChild(tbody);
        wrap.appendChild(table);
        this.bodyEl.appendChild(wrap);
    }

    /* ---------- 视图 3：看板 ---------- */

    renderBoard(rows) {
        const groups = new Map();
        rows.forEach((r) => {
            const key = r.group || this.text("sqlGroup", "结果");
            if (!groups.has(key)) {
                groups.set(key, []);
            }
            groups.get(key).push(r);
        });
        const board = document.createElement("div");
        board.className = "lp-board";
        Array.from(groups.entries())
            .sort((a, b) => b[1].length - a[1].length)
            .forEach(([title, items]) => {
                const col = document.createElement("div");
                col.className = "lp-col";
                const head = document.createElement("div");
                head.className = "lp-col__head";
                head.textContent = `${title} · ${items.length}`;
                head.title = items[0].hpath || title;
                col.appendChild(head);
                items.forEach((r) => {
                    const card = document.createElement("div");
                    card.className = "lp-card";
                    card.title = r.hpath || r.text || r.blockId;
                    card.textContent = this.snippet(r.text, 50) || r.title;
                    card.addEventListener("click", (event) => this.openRow(r, event.ctrlKey || event.metaKey));
                    card.addEventListener("contextmenu", (event) => this.rowMenu(r, event));
                    col.appendChild(card);
                });
                board.appendChild(col);
            });
        this.bodyEl.appendChild(board);
    }

    /* ---------- 交互 ---------- */

    openRow(row, newPane) {
        if (!row) {
            return;
        }
        if (row.blockId && row.blockId !== row.docId) {
            this.openBlock(row.blockId, newPane);
            return;
        }
        const id = row.docId || row.blockId;
        if (id) {
            this.openDoc(id, !!newPane);
        }
    }

    async openBlock(blockId, newPane) {
        try {
            if (typeof openTab === "function") {
                await openTab({
                    app: this.app,
                    doc: { id: blockId, zoomIn: true, action: [Constants.CB_GET_FOCUS] },
                    keepCursor: false,
                    removeCurrentTab: false,
                    position: newPane ? "right" : undefined,
                });
                return;
            }
        } catch (err) {
            this.log("openBlock-failed", this.errText(err));
            this.flushLogSoon();
        }
        window.open(`siyuan://blocks/${blockId}`);
    }

    async openDoc(docId, newPane) {
        try {
            if (typeof openTab === "function") {
                // keepCursor 会把标签页开到后台，必须关掉才会真正切换
                await openTab({
                    app: this.app,
                    doc: { id: docId, action: [Constants.CB_GET_FOCUS] },
                    keepCursor: false,
                    removeCurrentTab: false,
                    position: newPane ? "right" : undefined,
                });
                return;
            }
        } catch (err) {
            this.log("openTab-failed", this.errText(err));
            this.flushLogSoon();
        }
        window.open(`siyuan://blocks/${docId}`);
    }

    /** 右键菜单：与原生文档树/数据库一致的操作项 */
    rowMenu(row, event) {
        event.preventDefault();
        event.stopPropagation();
        const menu = new Menu("lp-row-menu");
        menu.addItem({
            icon: "iconOpen",
            label: this.text("menuOpen", "打开"),
            click: () => this.openRow(row, false),
        });
        menu.addItem({
            icon: "iconSplitLR",
            label: this.text("menuOpenRight", "在右侧打开"),
            click: () => this.openRow(row, true),
        });
        menu.addSeparator();
        menu.addItem({
            icon: "iconCopy",
            label: this.text("menuCopyRef", "复制引用"),
            click: () => this.copy(`((${row.blockId} "${(row.text || row.title || "").slice(0, 40)}"))`),
        });
        menu.addItem({
            icon: "iconCopy",
            label: this.text("menuCopyId", "复制块 ID"),
            click: () => this.copy(row.blockId),
        });
        menu.open({ x: event.clientX, y: event.clientY });
    }

    docMenu(row, event) {
        event.preventDefault();
        event.stopPropagation();
        if (!row.docId) {
            return;
        }
        const menu = new Menu("lp-doc-menu");
        menu.addItem({
            icon: "iconOpen",
            label: this.text("menuOpen", "打开"),
            click: () => this.openDoc(row.docId, false),
        });
        menu.addItem({
            icon: "iconSplitLR",
            label: this.text("menuOpenRight", "在右侧打开"),
            click: () => this.openDoc(row.docId, true),
        });
        menu.open({ x: event.clientX, y: event.clientY });
    }

    copy(text) {
        try {
            navigator.clipboard.writeText(text);
            showMessage(this.text("copied", "已复制"), 1500, "info");
        } catch (err) {
            this.log("copy-failed", String(err));
        }
    }

    snippet(text, len) {
        const clean = String(text || "").replace(/\s+/g, " ").trim();
        const max = len || 80;
        return clean.length > max ? clean.slice(0, max) + "…" : clean;
    }

    shortPath(path) {
        const p = String(path || "");
        const parts = p.split("/").filter(Boolean);
        return parts.length > 1 ? parts.slice(-2).join("/") : p;
    }

    /** 内核的 updated 是 YYYYMMDDHHMMSS 字符串 */
    fmtTime(value) {
        const s = String(value || "");
        if (/^\d{14}$/.test(s)) {
            return `${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
        }
        return s;
    }

    setFoot(text) {
        if (this.footEl) {
            this.footEl.textContent = text;
        }
    }

    /* ---------- 文档跟随 ---------- */

    setupEventBus() {
        this.eventBus.on("switch-protyle", (event) => {
            const protyle = event && event.detail ? event.detail.protyle : null;
            const rootID = protyle && protyle.block ? protyle.block.rootID : "";
            if (!rootID) {
                return;
            }
            const title = protyle.title && protyle.title.textContent ? protyle.title.textContent.trim() : "";
            this.setCurrentDoc({ id: rootID, title });
        });

        this.eventBus.on("loaded-protyle-static", () => {
            setTimeout(() => this.syncCurrentDoc(), 80);
        });
    }

    syncCurrentDoc() {
        try {
            const editors = getAllEditor() || [];
            let picked = null;
            let fallback = null;
            for (const ed of editors) {
                const p = ed && ed.protyle;
                if (!p || !p.block || !p.block.rootID) {
                    continue;
                }
                const visible = p.element && p.element.offsetParent !== null;
                const title = p.title && p.title.textContent ? p.title.textContent.trim() : "";
                if (visible) {
                    picked = { id: p.block.rootID, title };
                    break;
                }
                if (!fallback) {
                    fallback = { id: p.block.rootID, title };
                }
            }
            const doc = picked || fallback;
            if (doc) {
                this.setCurrentDoc(doc);
            }
        } catch (err) {
            this.log("sync-current-doc-failed", this.errText(err));
        }
    }

    setCurrentDoc(doc) {
        const prev = this.currentDoc;
        const same = prev && prev.id === doc.id;
        this.currentDoc = {
            id: doc.id,
            title: doc.title || (same ? prev.title : ""),
            hpath: same ? prev.hpath : "",
            box: same ? prev.box : "",
            metaFor: same ? prev.metaFor : "",
        };
        this.syncUI();
        if (same) {
            return;
        }
        this.rows = [];
        this.rowsKey = "";
        this.expanded.clear();
        this.scheduleRefresh("doc-changed");
    }

    /* ---------- 设置 ---------- */

    setupSetting() {
        this.setting = new Setting({
            confirmCallback: async () => {
                const num = (id, def, min, max) => {
                    const v = Number(this.settingEl.querySelector(id).value) || def;
                    return Math.max(min, Math.min(max, Math.floor(v)));
                };
                this.cfg.cap = num("#lp-cap", DEFAULT_CFG.cap, 1, 500);
                this.cfg.ctxCap = num("#lp-ctxcap", DEFAULT_CFG.ctxCap, 1, 20);
                this.cfg.showCtx = this.settingEl.querySelector("#lp-showctx").checked;
                const sql = this.settingEl.querySelector("#lp-sql").value.trim();
                this.cfg.sql = sql;
                await this.persistCfg();
                showMessage(this.text("cfgSaved", "配置已保存"), 3000, "info");
                this.expanded.clear();
                this.refresh("setting", true);
            },
        });
        this.setting.addItem({
            title: this.text("capTitle", "条目上限"),
            description: this.text("capDesc", "单次最多展示多少条命中，1–500，默认 100"),
            createActionElement: () => this.numberInput("lp-cap", this.cfg.cap, 1, 500),
        });
        this.setting.addItem({
            title: this.text("showCtxTitle", "显示上下文"),
            description: this.text("showCtxDesc", "列表展开后显示命中的内容块"),
            createActionElement: () => {
                const input = document.createElement("input");
                input.id = "lp-showctx";
                input.className = "b3-switch";
                input.type = "checkbox";
                input.checked = !!this.cfg.showCtx;
                return input;
            },
        });
        this.setting.addItem({
            title: this.text("ctxCapTitle", "上下文条数"),
            description: this.text("ctxCapDesc", "每个分组最多显示几条，1–20，默认 3"),
            createActionElement: () => this.numberInput("lp-ctxcap", this.cfg.ctxCap, 1, 20),
        });
        this.setting.addItem({
            title: this.text("sqlTitle", "自定义 SQL"),
            description: this.text("sqlDesc", "只允许 select；可用变量 {{id}} {{title}} {{hpath}} {{notebook}} {{today}} {{now}}"),
            createActionElement: () => {
                const el = document.createElement("textarea");
                el.id = "lp-sql";
                el.className = "b3-text-field fn__block";
                el.rows = 6;
                el.value = this.cfg.sql || "";
                el.style.fontFamily = "var(--b3-font-family-code)";
                el.style.fontSize = "12px";
                return el;
            },
        });
        this.settingEl = this.setting.element;
    }

    numberInput(id, value, min, max) {
        const input = document.createElement("input");
        input.id = id;
        input.className = "b3-text-field fn__flex-1";
        input.type = "number";
        input.min = String(min);
        input.max = String(max);
        input.value = String(value);
        return input;
    }

    /* ---------- 诊断 ---------- */

    log(type, payload) {
        this.logs.push({ t: new Date().toISOString(), type, payload: payload === undefined ? null : payload });
        if (this.logs.length > 200) {
            this.logs = this.logs.slice(-200);
        }
    }

    flushLogSoon() {
        clearTimeout(this.logTimer);
        this.logTimer = setTimeout(() => this.flushLog().catch(() => {}), 300);
    }

    async flushLog() {
        try {
            const content = JSON.stringify(
                {
                    updated: new Date().toISOString(),
                    cfg: Object.assign({}, this.cfg, { state: Object.keys(this.cfg.state || {}).length }),
                    currentDoc: this.currentDoc,
                    rows: this.rows.length,
                    logs: this.logs,
                },
                null,
                2
            );
            const form = new FormData();
            form.append("path", DEBUG_PATH);
            form.append("isDir", "false");
            form.append("file", new File([content], "debug.log"));
            const appId = window.siyuan && window.siyuan.ws && window.siyuan.ws.app ? window.siyuan.ws.app.appId : "";
            if (appId) {
                form.append("app", appId);
            }
            await fetch(API.putFile, { method: "POST", body: form });
        } catch (err) {
            console.error("[link-panel] flushLog failed", err);
        }
    }
}

module.exports = LinkPanel;
