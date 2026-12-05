/* Shared layout, utilities, Home feed + hidden quiz entry, and Board views. */
(() => {
  "use strict";

  // Fallbacks used only when /api/settings cannot be reached; admins edit the live values.
  const DEFAULT_SETTINGS = {
    nav: [
      { id: "home", label: "Home", href: "/", visible: true },
      { id: "about", label: "About", href: "/about", visible: true },
      { id: "activities", label: "Activities", href: "/activities", visible: true },
      { id: "projects", label: "Projects", href: "/projects", visible: true },
      { id: "board", label: "Board", href: "/board", visible: true },
      { id: "apply", label: "Apply", href: "/apply", visible: true }
    ],
    categories: [
      { id: "notice", label: "공지" },
      { id: "activity", label: "활동" },
      { id: "recruit", label: "모집" }
    ]
  };

  let categoryLabels = Object.fromEntries(DEFAULT_SETTINGS.categories.map(c => [c.id, c.label]));
  let siteSettingsPromise = null;

  function loadSiteSettings() {
    if (!siteSettingsPromise) {
      siteSettingsPromise = window.VodaAPI.settings()
        .catch(() => DEFAULT_SETTINGS)
        .then(settings => {
          const categories = Array.isArray(settings.categories) && settings.categories.length
            ? settings.categories : DEFAULT_SETTINGS.categories;
          categoryLabels = Object.fromEntries(categories.map(c => [c.id, c.label]));
          return {
            nav: Array.isArray(settings.nav) && settings.nav.length ? settings.nav : DEFAULT_SETTINGS.nav,
            categories
          };
        });
    }
    return siteSettingsPromise;
  }

  const INSTAGRAM_URL = "https://www.instagram.com/voda_data_ai";
  const CONTACT_EMAIL = "2026voda@gmail.com";
  const BOARD_PAGE_SIZE = 6;
  const HOME_FEED_LIMIT = 6;

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === "className") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key === "dataset") {
          for (const [dk, dv] of Object.entries(value)) node.dataset[dk] = dv;
        } else if (key.startsWith("on") && typeof value === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (value === true) {
          node.setAttribute(key, "");
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatDate(timestamp) {
    if (!timestamp) return "";
    const date = new Date(Number(timestamp));
    if (Number.isNaN(date.getTime())) return "";
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Seoul",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).formatToParts(date);
      const get = type => parts.find(p => p.type === type)?.value || "";
      return `${get("year")}.${get("month")}.${get("day")}`;
    } catch {
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, "0");
      const d = String(date.getDate()).padStart(2, "0");
      return `${y}.${m}.${d}`;
    }
  }

  function categoryLabel(category) {
    if (Object.hasOwn(categoryLabels, category)) return categoryLabels[category];
    return category === "activity" ? "활동" : "기타";
  }

  // Category filter buttons rendered from the admin-managed list. "전체" always comes first.
  function renderCategoryButtons(group, categories, dataKey) {
    clear(group);
    const entries = [{ id: "all", label: "전체" }, ...categories];
    for (const category of entries) {
      group.append(el("button", {
        type: "button",
        className: "filter-btn",
        "aria-pressed": "false",
        dataset: { [dataKey]: category.id },
        text: category.label
      }));
    }
    return Array.from(group.querySelectorAll("button"));
  }

  function photoCountBadge(post) {
    const count = Array.isArray(post.photos) ? post.photos.length : 0;
    if (!count) return null;
    return el("span", { className: "feed-photo", text: `사진 ${count}` });
  }

  function renderState(container, { type, message, onRetry }) {
    clear(container);
    const box = el("div", {
      className: type === "error" ? "state-box state-box-error" : "state-box",
      role: type === "error" ? "alert" : "status"
    }, el("p", { text: message }));
    if (type === "error" && typeof onRetry === "function") {
      box.append(el("button", {
        type: "button",
        className: "btn",
        text: "다시 시도",
        onClick: onRetry
      }));
    }
    container.append(box);
  }

  function isPlainClick(event) {
    return !event.defaultPrevented &&
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey;
  }

  window.VodaUI = { el, clear, formatDate, categoryLabel, renderState, isPlainClick, loadSiteSettings };

  /* ---------------------------------------------------------------- Shell */

  function currentPageId() {
    if (document.body.dataset.page) return document.body.dataset.page;
    const path = window.location.pathname.replace(/\/+$/, "") || "/";
    if (path === "/") return "home";
    return path.slice(1).split("/")[0];
  }

  function mountHeader() {
    const header = document.getElementById("site-header");
    if (!header) return;
    header.className = "site-header";
    clear(header);

    const active = currentPageId();
    const logo = el("img", {
      src: "/images/logo.webp",
      alt: "VODA",
      width: "788",
      height: "190",
      className: "brand-logo"
    });
    const brandLink = el("a", {
      href: "/",
      className: "brand-link",
      "aria-label": "VODA 홈"
    }, logo);

    const nav = el("nav", {
      id: "site-nav",
      className: "nav",
      "aria-label": "주 메뉴"
    });

    function isExternal(href) {
      try {
        return new URL(href, window.location.origin).origin !== window.location.origin;
      } catch {
        return false;
      }
    }

    function renderNav(items) {
      clear(nav);
      const visible = items.filter(item => item.visible !== false);
      const here = window.location.pathname.replace(/\/+$/, "") + window.location.search;
      // A menu item whose full address matches this page wins; otherwise match by page id.
      const exact = visible.find(item => !isExternal(item.href) && item.href.replace(/\/+$/, "") === here && here !== "");
      for (const item of visible) {
        const attrs = { href: item.href, className: "nav-link", text: item.label };
        if (isExternal(item.href)) {
          attrs.target = "_blank";
          attrs.rel = "noopener noreferrer";
        }
        if (exact ? item === exact : item.id === active) attrs["aria-current"] = "page";
        nav.append(el("a", attrs));
      }
    }

    const menuBtn = el("button", {
      type: "button",
      className: "menu-button",
      "aria-expanded": "false",
      "aria-controls": "site-nav",
      "aria-label": "메뉴 열기",
      text: "메뉴"
    });

    function setMenuOpen(open) {
      nav.classList.toggle("is-open", open);
      menuBtn.setAttribute("aria-expanded", String(open));
      menuBtn.setAttribute("aria-label", open ? "메뉴 닫기" : "메뉴 열기");
      menuBtn.textContent = open ? "닫기" : "메뉴";
    }

    menuBtn.addEventListener("click", () => {
      setMenuOpen(!nav.classList.contains("is-open"));
    });

    nav.addEventListener("click", event => {
      if (event.target.closest("a") && nav.classList.contains("is-open")) {
        setMenuOpen(false);
      }
    });

    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && nav.classList.contains("is-open")) {
        setMenuOpen(false);
        menuBtn.focus();
      }
    });

    // The member portal link is a utility action, not a menu item, so it stays outside the editable nav.
    const portalLink = el("a", { href: "/portal/", className: "portal-link", text: "멤버 포털" });
    const actions = el("div", { className: "header-actions" }, portalLink, menuBtn);
    header.append(el("div", { className: "container header-inner" }, brandLink, nav, actions));
    loadSiteSettings().then(settings => renderNav(settings.nav));
  }

  function mountFooter() {
    const footer = document.getElementById("site-footer");
    if (!footer) return;
    footer.className = "site-footer";
    clear(footer);

    const brand = el("p", {
      className: "footer-brand",
      text: "VODA · Value-Oriented Data Analysis"
    });

    const links = el("div", { className: "footer-links" },
      el("a", {
        href: INSTAGRAM_URL,
        target: "_blank",
        rel: "noopener noreferrer",
        className: "footer-link",
        text: "Instagram (@voda_data_ai)"
      }),
      el("a", {
        href: `mailto:${CONTACT_EMAIL}`,
        className: "footer-link",
        text: CONTACT_EMAIL
      }),
      el("a", {
        href: "/admin",
        className: "footer-link footer-admin-link",
        text: "관리자"
      })
    );

    const startYear = 2026;
    const thisYear = new Date().getFullYear();
    const years = thisYear > startYear ? `${startYear}–${thisYear}` : String(startYear);
    const legal = el("div", { className: "footer-legal" },
      el("p", { className: "footer-copyright", text: `© ${years} VODA (Value-Oriented Data Analysis). All rights reserved.` }),
      el("p", { className: "footer-ai-notice", text: "이 홈페이지는 AI 도구를 활용하여 제작되었습니다." })
    );

    footer.append(
      el("div", { className: "container footer-inner" }, brand, links),
      el("div", { className: "container" }, legal)
    );
  }

  /* ---------------------------------------------------------------- Home */

  function initHiddenQuizTrigger() {
    const trigger = document.getElementById("secret-quiz-trigger");
    if (!trigger) return;
    let clicks = 0;
    let lastClick = 0;
    const WINDOW_MS = 2000;

    trigger.addEventListener("click", () => {
      const now = Date.now();
      if (now - lastClick > WINDOW_MS) clicks = 0;
      lastClick = now;
      clicks += 1;
      if (clicks >= 5) {
        clicks = 0;
        window.location.href = "/analysis/quiz/";
      }
    });
  }

  function initHomeFeed() {
    const section = document.getElementById("home-notices");
    const listContainer = document.getElementById("home-posts");
    if (!section || !listContainer) return;

    const filterGroup = section.querySelector(".filter-group");
    let filterButtons = [];
    const moreLink = section.querySelector(".home-more");

    function moreTarget(category) {
      if (category === "all") return { href: "/board", label: "더보기" };
      if (category === "activity") return { href: "/activities", label: `${categoryLabel(category)} 더보기` };
      return { href: `/board?category=${encodeURIComponent(category)}`, label: `${categoryLabel(category)} 더보기` };
    }

    let currentCategory = "all";
    let combinedItems = [];
    let loaded = false;

    function updateControls() {
      for (const btn of filterButtons) {
        const active = btn.dataset.category === currentCategory;
        btn.setAttribute("aria-pressed", String(active));
        btn.classList.toggle("is-active", active);
      }
      if (moreLink) {
        const target = moreTarget(currentCategory);
        moreLink.setAttribute("href", target.href);
        moreLink.textContent = target.label;
      }
    }

    function renderList() {
      const filtered = currentCategory === "all"
        ? combinedItems
        : combinedItems.filter(item => item.category === currentCategory);
      const visible = filtered.slice(0, HOME_FEED_LIMIT);

      if (!visible.length) {
        renderState(listContainer, {
          type: "empty",
          message: "등록된 소식이 없습니다."
        });
        return;
      }

      clear(listContainer);
      const ul = el("ul", { className: "feed-list" });
      for (const item of visible) {
        const tagClass = item.pinned ? "tag tag-accent" : "tag";
        const link = el("a", { href: item.href, className: "feed-link" },
          el("span", { className: tagClass, text: categoryLabel(item.category) }),
          el("span", { className: "feed-title" }, item.title, photoCountBadge(item)),
          el("span", { className: "feed-date", text: item.date })
        );
        ul.append(el("li", { className: "feed-item" }, link));
      }
      listContainer.append(ul);
    }

    async function load() {
      renderState(listContainer, { type: "loading", message: "소식을 불러오는 중입니다..." });
      try {
        const [boardPosts, activities] = await Promise.all([
          window.VodaAPI.list("board"),
          window.VodaAPI.list("activities"),
          loadSiteSettings()
        ]);
        const normalizedBoard = (boardPosts || []).map(post => ({
          id: post.id,
          kind: "board",
          category: post.category || "notice",
          pinned: Boolean(post.pinned),
          title: post.title || "",
          photos: post.photos || [],
          date: post.date || formatDate(post.createdAt),
          createdAt: Number(post.createdAt || 0),
          href: `/board?id=${encodeURIComponent(post.id)}`
        }));
        const normalizedActivities = (activities || []).map(act => ({
          id: act.id,
          kind: "activities",
          category: "activity",
          pinned: false,
          title: act.title || "",
          date: formatDate(act.createdAt),
          createdAt: Number(act.createdAt || 0),
          href: `/activities#activity-${encodeURIComponent(act.id)}`
        }));
        combinedItems = [...normalizedBoard, ...normalizedActivities].sort((a, b) => {
          if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
          return String(b.id).localeCompare(String(a.id));
        });
        loaded = true;
        renderList();
      } catch (error) {
        renderState(listContainer, {
          type: "error",
          message: error.message || "소식을 불러오지 못했습니다.",
          onRetry: load
        });
      }
    }

    function bindFilters(categories) {
      filterButtons = renderCategoryButtons(filterGroup, categories, "category");
      for (const btn of filterButtons) {
        btn.addEventListener("click", () => {
          currentCategory = btn.dataset.category || "all";
          updateControls();
          if (loaded) renderList();
        });
      }
      updateControls();
    }

    if (filterGroup) loadSiteSettings().then(settings => bindFilters(settings.categories));
    load();
  }

  /* ---------------------------------------------------------------- Board */

  function initBoardPage() {
    const listView = document.getElementById("voda-board-list");
    const detailView = document.getElementById("voda-board-detail");
    const pinnedContainer = document.getElementById("voda-board-pinned");
    const postsContainer = document.getElementById("voda-board-posts");
    const paginationContainer = document.getElementById("voda-board-pagination");
    const searchForm = document.getElementById("voda-board-search");
    const backLink = document.getElementById("voda-board-back");
    const detailContent = document.getElementById("voda-board-detail-content");
    if (!listView || !detailView || !postsContainer) return;

    const categoryGroup = listView.querySelector(".filter-group");
    let categoryButtons = [];
    let categoryIds = ["notice", "activity", "recruit"];
    const searchInput = searchForm ? searchForm.querySelector("[name=keyword]") : null;

    let allPosts = null;
    let state = { category: "all", keyword: "", page: 1 };
    let lastListUrl = "/board";
    const listTitle = "게시판 | VODA";

    function readUrlState() {
      const params = new URLSearchParams(window.location.search);
      const id = params.get("id");
      const rawCat = params.get("category") || "all";
      const category = rawCat === "all" || categoryIds.includes(rawCat) ? rawCat : "all";
      const keyword = (params.get("q") || "").trim();
      const rawPage = parseInt(params.get("page") || "1", 10);
      const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
      return { id, category, keyword, page };
    }

    function buildListUrl(next) {
      const params = new URLSearchParams();
      if (next.category && next.category !== "all") params.set("category", next.category);
      if (next.keyword) params.set("q", next.keyword);
      if (next.page && next.page > 1) params.set("page", String(next.page));
      const qs = params.toString();
      return qs ? `/board?${qs}` : "/board";
    }

    function updateFilterUi() {
      for (const btn of categoryButtons) {
        const active = btn.dataset.boardCategory === state.category;
        btn.setAttribute("aria-pressed", String(active));
        btn.classList.toggle("is-active", active);
      }
      if (searchInput && searchInput.value !== state.keyword) {
        searchInput.value = state.keyword;
      }
    }

    function openDetailUrl(id) {
      const url = `/board?id=${encodeURIComponent(id)}`;
      window.history.pushState(null, "", url);
      syncFromLocation();
    }

    function bindPostLink(link, id) {
      link.addEventListener("click", event => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        openDetailUrl(id);
      });
    }

    function renderPinned() {
      clear(pinnedContainer);
      const pinned = (allPosts || []).filter(post => post.pinned).slice(0, 2);
      if (!pinned.length) {
        pinnedContainer.hidden = true;
        return;
      }
      pinnedContainer.hidden = false;
      const ul = el("ul", { className: "board-pinned-list" });
      for (const post of pinned) {
        const href = `/board?id=${encodeURIComponent(post.id)}`;
        const link = el("a", { href, className: "board-pinned-link" },
          el("span", { className: "tag tag-accent", text: "고정" }),
          el("span", { className: "feed-title", text: post.title }),
          el("span", { className: "feed-date", text: post.date || formatDate(post.createdAt) })
        );
        bindPostLink(link, post.id);
        ul.append(el("li", { className: "board-pinned-item" }, link));
      }
      pinnedContainer.append(
        el("p", { className: "board-pinned-label", text: "고정 공지" }),
        ul
      );
    }

    function renderListContents() {
      updateFilterUi();
      renderPinned();

      const lowerKeyword = state.keyword.toLowerCase();
      const filtered = (allPosts || []).filter(post => {
        if (state.category !== "all" && post.category !== state.category) return false;
        if (lowerKeyword && !String(post.title || "").toLowerCase().includes(lowerKeyword)) return false;
        return true;
      });

      const totalPages = Math.max(1, Math.ceil(filtered.length / BOARD_PAGE_SIZE));
      if (state.page > totalPages) state.page = totalPages;

      clear(paginationContainer);

      if (!filtered.length) {
        renderState(postsContainer, {
          type: "empty",
          message: state.keyword ? "검색 결과가 없습니다." : "등록된 게시물이 없습니다."
        });
        return;
      }

      const start = (state.page - 1) * BOARD_PAGE_SIZE;
      const pageItems = filtered.slice(start, start + BOARD_PAGE_SIZE);

      clear(postsContainer);
      const ul = el("ul", { className: "board-posts" });
      for (const post of pageItems) {
        const href = `/board?id=${encodeURIComponent(post.id)}`;
        const link = el("a", { href, className: "feed-link" },
          el("span", { className: post.pinned ? "tag tag-accent" : "tag", text: categoryLabel(post.category) }),
          el("span", { className: "feed-title" }, post.title, photoCountBadge(post)),
          el("span", { className: "feed-date", text: post.date || formatDate(post.createdAt) })
        );
        bindPostLink(link, post.id);
        ul.append(el("li", { className: "board-post-item" }, link));
      }
      postsContainer.append(ul);

      if (totalPages > 1) {
        const prevBtn = el("button", {
          type: "button",
          className: "page-btn",
          text: "이전",
          disabled: state.page <= 1,
          "aria-label": "이전 페이지",
          onClick: () => navigateList({ ...state, page: state.page - 1 })
        });
        paginationContainer.append(prevBtn);

        for (let p = 1; p <= totalPages; p += 1) {
          const btnAttrs = {
            type: "button",
            className: "page-btn",
            text: String(p),
            onClick: () => navigateList({ ...state, page: p })
          };
          if (p === state.page) btnAttrs["aria-current"] = "page";
          paginationContainer.append(el("button", btnAttrs));
        }

        const nextBtn = el("button", {
          type: "button",
          className: "page-btn",
          text: "다음",
          disabled: state.page >= totalPages,
          "aria-label": "다음 페이지",
          onClick: () => navigateList({ ...state, page: state.page + 1 })
        });
        paginationContainer.append(nextBtn);
      }
    }

    async function loadList() {
      pinnedContainer.hidden = true;
      clear(paginationContainer);
      renderState(postsContainer, { type: "loading", message: "게시물을 불러오는 중입니다..." });
      try {
        allPosts = await window.VodaAPI.list("board");
        renderListContents();
      } catch (error) {
        allPosts = null;
        renderState(postsContainer, {
          type: "error",
          message: error.message || "게시물을 불러오지 못했습니다.",
          onRetry: loadList
        });
      }
    }

    async function loadDetail(id) {
      renderState(detailContent, { type: "loading", message: "게시물을 불러오는 중입니다..." });
      try {
        const post = await window.VodaAPI.get("board", id);
        clear(detailContent);
        const header = el("div", { className: "board-detail-header" },
          el("div", { className: "board-detail-meta" },
            el("span", { className: post.pinned ? "tag tag-accent" : "tag", text: categoryLabel(post.category) }),
            post.pinned ? el("span", { className: "tag tag-accent", text: "고정" }) : null,
            el("span", { text: post.date || formatDate(post.createdAt) })
          ),
          el("h2", { className: "board-detail-title", text: post.title || "" })
        );
        const body = el("div", { className: "board-detail-body", text: post.content || "" });
        detailContent.append(header, body);
        const photos = Array.isArray(post.photos) ? post.photos : [];
        if (photos.length) {
          const gallery = el("div", { className: "board-photos", "aria-label": "첨부 사진" });
          photos.forEach((photo, i) => {
            gallery.append(el("a", {
              href: photo.url,
              className: "board-photo-link",
              target: "_blank",
              rel: "noopener",
              "aria-label": `사진 ${i + 1} 원본 보기 (새 탭)`
            }, el("img", {
              src: photo.url,
              alt: `${post.title || "게시물"} 사진 ${i + 1}/${photos.length}`,
              loading: i < 2 ? "eager" : "lazy",
              className: "board-photo"
            })));
          });
          detailContent.append(gallery);
        }
        document.title = `${post.title || "게시물"} | VODA 게시판`;
      } catch (error) {
        renderState(detailContent, {
          type: "error",
          message: error.status === 404
            ? "게시물을 찾을 수 없습니다."
            : (error.message || "게시물을 불러오지 못했습니다."),
          onRetry: error.status === 404 ? null : () => loadDetail(id)
        });
      }
    }

    function navigateList(next) {
      state = { category: next.category, keyword: next.keyword, page: next.page };
      const url = buildListUrl(state);
      lastListUrl = url;
      window.history.pushState(null, "", url);
      if (allPosts === null) loadList();
      else renderListContents();
    }

    function syncFromLocation() {
      const urlState = readUrlState();
      if (urlState.id) {
        listView.hidden = true;
        detailView.hidden = false;
        if (backLink) backLink.setAttribute("href", lastListUrl);
        loadDetail(urlState.id);
      } else {
        detailView.hidden = true;
        listView.hidden = false;
        document.title = listTitle;
        state = {
          category: urlState.category,
          keyword: urlState.keyword,
          page: urlState.page
        };
        lastListUrl = buildListUrl(state);
        if (allPosts === null) loadList();
        else renderListContents();
      }
    }


    if (searchForm) {
      searchForm.addEventListener("submit", event => {
        event.preventDefault();
        const keyword = searchInput ? searchInput.value.trim() : "";
        navigateList({ ...state, keyword, page: 1 });
      });
    }

    if (backLink) {
      backLink.addEventListener("click", event => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        window.history.pushState(null, "", lastListUrl);
        syncFromLocation();
      });
    }

    window.addEventListener("popstate", syncFromLocation);
    loadSiteSettings().then(settings => {
      categoryIds = settings.categories.map(c => c.id);
      if (categoryGroup) {
        categoryButtons = renderCategoryButtons(categoryGroup, settings.categories, "boardCategory");
        for (const btn of categoryButtons) {
          btn.addEventListener("click", () => {
            navigateList({ ...state, category: btn.dataset.boardCategory || "all", page: 1 });
          });
        }
      }
      syncFromLocation();
    });
  }

  /* ---------------------------------------------------------------- Apply */

  // The static HTML is the fallback; the admin-edited content replaces it once loaded.
  async function initApplyPage() {
    const section = document.getElementById("apply-status");
    if (!section) return;
    let page;
    try {
      page = await window.VodaAPI.applyPage();
    } catch {
      return;
    }
    const tag = document.getElementById("apply-tag");
    tag.textContent = page.status;
    tag.className = page.open ? "tag tag-accent" : "tag";
    document.getElementById("apply-heading").textContent = page.heading;
    const copy = document.getElementById("apply-copy");
    copy.textContent = page.body;
    copy.hidden = !page.body;

    const buttons = document.getElementById("apply-buttons");
    clear(buttons);
    for (const button of page.buttons || []) {
      const attrs = { href: button.href, className: button.primary ? "btn btn-primary" : "btn", text: button.label };
      try {
        if (new URL(button.href, window.location.origin).origin !== window.location.origin) {
          attrs.target = "_blank";
          attrs.rel = "noopener noreferrer";
        }
      } catch {
        continue;
      }
      buttons.append(el("a", attrs));
    }
    buttons.hidden = !buttons.childElementCount;

    section.querySelector(".apply-poster")?.remove();
    if (page.photo) {
      section.append(el("img", {
        src: page.photo.url,
        alt: `${page.heading} 안내 이미지`,
        className: "apply-poster",
        loading: "lazy"
      }));
    }
  }

  /* ---------------------------------------------------------------- Init */

  document.addEventListener("DOMContentLoaded", () => {
    mountHeader();
    mountFooter();
    initHiddenQuizTrigger();
    initHomeFeed();
    initBoardPage();
    initApplyPage();
  });
})();
