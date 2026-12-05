(() => {
  "use strict";

  /* ==================================================
     01. 저장소와 기본 설정
     방문자용 script.js·content.js와 같은 이름을 사용합니다.
     이름을 바꾸면 기존 데이터가 보이지 않을 수 있습니다.
  ================================================== */



  const MAX_PHOTO_SIZE = 10 * 1024 * 1024;
  const ALLOWED_PHOTO_TYPES = [
    "image/jpeg",
    "image/png",
    "image/webp"
  ];

  const TAB_NAMES = {
    board: "Board",
    projects: "Projects",
    activities: "Activities"
  };

  /* ==================================================
     02. HTML 요소와 현재 편집 상태
  ================================================== */

  const form = document.querySelector("#editor-form");
  const list = document.querySelector("#admin-list");
  const imageInput = document.querySelector("#image-input");
  const preview = document.querySelector("#image-preview");
  const message = document.querySelector("#admin-message");

  const saveButton = document.querySelector("#save-button");
  const deleteButton = document.querySelector("#delete-button");
  const newButton = document.querySelector("#new-button");
  const tabButtons = [...document.querySelectorAll("[data-tab]")];

  const listHeading = document.querySelector("#list-heading");
  const editorHeading = document.querySelector("#editor-heading");

  const fields = {
    title: form.elements.namedItem("title"),
    body: form.elements.namedItem("body"),
    category: form.elements.namedItem("category"),
    pinned: form.elements.namedItem("pinned"),
    projectCategory: form.elements.namedItem("projectCategory"),
    link: form.elements.namedItem("link")
  };

  // 탭마다 표시할 입력 영역
  const conditionalFields = [
    { id: "category-field", tabs: ["board"] },
    { id: "pinned-field", tabs: ["board"] },
    { id: "project-category-field", tabs: ["projects"] },
    { id: "link-field", tabs: ["projects"] },
    { id: "image-field", tabs: ["board", "projects", "activities"] }
  ];

  let currentTab = "board";
  let selectedId = null;
  let items = [];
  let photos = [];

  let previewURLs = [];


  const BUILTIN_NAV = new Set(["home", "about", "activities", "projects", "board", "apply"]);
  const DEFAULT_CATEGORIES = [
    { id: "notice", label: "공지" },
    { id: "activity", label: "활동" },
    { id: "recruit", label: "모집" }
  ];
  const settingsPanel = document.querySelector("#settings-panel");
  const contentLayout = document.querySelector(".admin-layout");
  const settingsForm = document.querySelector("#settings-form");
  const navRows = document.querySelector("#nav-rows");
  const categoryRows = document.querySelector("#category-rows");
  const settingsMessage = document.querySelector("#settings-message");
  const applyPanel = document.querySelector("#apply-panel");
  const applyForm = document.querySelector("#apply-form");
  const applyButtonRows = document.querySelector("#apply-button-rows");
  const applyPhotoInput = document.querySelector("#apply-photo-input");
  const applyPhotoPreview = document.querySelector("#apply-photo-preview");
  const applyMessage = document.querySelector("#apply-message");
  let mode = "content";   // "content" (Board/Projects/Activities), "apply" or "settings"
  let draft = null;       // settings being edited
  let settingsDirty = false;
  let applyDraft = null;  // Apply page being edited
  let applyPhoto = null;  // {id, name, url} saved, {name, blob} new, or null
  let applyPhotoURL = null;
  let applyDirty = false;

  let busy = false;
  let ready = false;
  let dirty = false;
  let sessionExpired = false;

  /* ==================================================
     03. 저장소 읽기·쓰기
     Board / Projects / Activities: 서버 API
  ================================================== */

  function sortItems(value) {
    return [...value].sort((a, b) => b.createdAt - a.createdAt);
  }
  async function readItems(tab) { return VodaAPI.list(tab); }

  /* ==================================================
     04. 공통 화면 처리와 변경사항 확인
  ================================================== */

  function makeElement(tag, className = "", text) {
    const element = document.createElement(tag);

    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;

    return element;
  }

  function setMessage(text, isError = false) {
    message.textContent = text;
    message.classList.toggle("error", isError);
    message.setAttribute("role", isError ? "alert" : "status");
  }

  /* Success notice: a banner at the top of the screen with a link to the changed page. */
  const toast = document.createElement("div");
  toast.id = "admin-toast";
  toast.className = "admin-toast";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.hidden = true;
  document.body.append(toast);
  let toastTimer = null;

  function showToast(text, href) {
    toast.replaceChildren(makeElement("strong", "", "반영 완료"), makeElement("span", "", text));
    if (href) {
      const link = makeElement("a", "", "홈페이지에서 확인 ↗");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener";
      toast.append(link);
    }
    const close = makeElement("button", "admin-toast-close", "닫기");
    close.type = "button";
    close.addEventListener("click", () => { toast.hidden = true; });
    toast.append(close);
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 6000);
  }

  function itemPageURL(tab, item) {
    if (tab === "board") return item ? `/board?id=${encodeURIComponent(item.id)}` : "/board";
    if (tab === "activities") return item ? `/activities#activity-${encodeURIComponent(item.id)}` : "/activities";
    return "/projects";
  }

  function errorText(error) {
    return error?.message || "알 수 없는 오류가 발생했습니다.";
  }

  function markDirty() {
    if (busy || !ready) return;

    // Announce only the first change, so an unread error message is not overwritten per keystroke.
    if (dirty) return;
    dirty = true;
    if (!sessionExpired) setMessage("변경사항이 있습니다. 저장 버튼을 눌러주세요.");
  }

  function canLeaveEditor() {
    if (!dirty) return true;

    return window.confirm(
      "저장하지 않은 변경사항이 있습니다. 저장하지 않고 이동할까요?"
    );
  }

  // 숨긴 영역의 입력칸도 비활성화합니다.
  // 예: Activities에서는 프로젝트 URL의 유효성 검사를 하지 않습니다.
  function updateControls() {
    const editorDisabled = busy || !ready;

    for (const control of form.querySelectorAll(
      "input, select, textarea, button"
    )) {
      control.disabled = editorDisabled;
    }

    for (const field of conditionalFields) {
      const container = document.getElementById(field.id);
      const visible = field.tabs.includes(currentTab);

      container.hidden = !visible;

      for (const control of container.querySelectorAll(
        "input, select, textarea, button"
      )) {
        control.disabled = editorDisabled || !visible;
      }
    }

    // 사진의 처음과 끝에서는 이동할 수 없는 방향을 비활성화합니다.
    for (const button of preview.querySelectorAll("button")) {
      button.disabled =
        editorDisabled || button.dataset.unavailable === "true";
    }

    for (const button of list.querySelectorAll("button")) {
      button.disabled = busy || !ready;
    }

    newButton.disabled = editorDisabled;
    deleteButton.disabled = editorDisabled || !selectedId;

    // 처음 목록을 불러오는 데 실패해도 다른 탭으로 이동할 수 있습니다.
    tabButtons.forEach(button => {
      button.disabled = busy;
    });

    for (const control of [...settingsForm.querySelectorAll("input, textarea, button"),
      ...applyForm.querySelectorAll("input, textarea, button")]) {
      control.disabled = busy || control.dataset.unavailable === "true";
    }

    form.setAttribute("aria-busy", String(busy));
    list.setAttribute("aria-busy", String(busy));
  }

  function setBusy(value) {
    busy = value;
    updateControls();
  }

  /* ==================================================
     05. 왼쪽 항목 목록
  ================================================== */

  function renderList() {
    list.replaceChildren();

    if (items.length === 0) {
      list.append(
        makeElement("li", "list-empty", "등록된 항목이 없습니다.")
      );
      return;
    }

    for (const item of items) {
      const li = document.createElement("li");

      // 고정 게시글 표시
      const title = currentTab === "board" && item.pinned
       ? `[고정] ${item.title}`
        : item.title;

      const button = makeElement("button", "", title);

      button.type = "button";
      button.classList.toggle("active", item.id === selectedId);
      button.setAttribute(
        "aria-pressed",
        String(item.id === selectedId)
      );

      button.addEventListener("click", () => {
        if (busy || !ready || item.id === selectedId) return;
        if (!canLeaveEditor()) return;

        editItem(item);
      });

      li.append(button);
      list.append(li);
    }

    updateControls();
  }

  /* ==================================================
     06. 사진 미리보기·삭제·순서 변경
  ================================================== */

  function releasePreviewURLs() {
    previewURLs.forEach(url => URL.revokeObjectURL(url));
    previewURLs = [];
  }

  function movePhoto(index, direction) {
    if (busy || !ready) return;

    const target = index + direction;
    if (target < 0 || target >= photos.length) return;

    [photos[index], photos[target]] =
      [photos[target], photos[index]];

    markDirty();
    renderPhotos();
  }

  function renderPhotos() {
    releasePreviewURLs();
    preview.replaceChildren();

    photos.forEach((photo, index) => {
      const card = makeElement("div", "image-card");
      const img = document.createElement("img");
      const url = photo.blob ? URL.createObjectURL(photo.blob) : photo.url;

      if (photo.blob) previewURLs.push(url);
      img.src = url;
      img.alt = `선택한 사진 ${index + 1}`;

      const caption = makeElement(
        "p",
        "",
        `${index + 1}. ${photo.name}`
      );

      const controls = makeElement("div", "image-controls");
      const previous = makeElement("button", "", "←");
      const next = makeElement("button", "", "→");
      const remove = makeElement("button", "", "삭제");

      previous.type = next.type = remove.type = "button";

      previous.setAttribute("aria-label", "사진 앞으로 이동");
      next.setAttribute("aria-label", "사진 뒤로 이동");
      remove.setAttribute(
        "aria-label",
        `${index + 1}번 사진 삭제`
      );

      previous.dataset.unavailable = String(index === 0);
      next.dataset.unavailable = String(
        index === photos.length - 1
      );

      previous.addEventListener("click", () => movePhoto(index, -1));
      next.addEventListener("click", () => movePhoto(index, 1));

      remove.addEventListener("click", () => {
        if (busy || !ready) return;

        photos.splice(index, 1);
        markDirty();
        renderPhotos();
      });

      controls.append(previous, next, remove);
      card.append(img, caption, controls);
      preview.append(card);
    });

    updateControls();
  }

  /* ==================================================
     07. 새 항목 작성·기존 항목 편집
  ================================================== */

  function resetEditor() {
    selectedId = null;
    photos = [];
    dirty = false;

    form.reset();
    editorHeading.textContent = "새 항목 등록";
    saveButton.textContent = "등록";
    deleteButton.hidden = true;

    setMessage("");
    renderPhotos();
    renderList();
    updateControls();
  }

  function editItem(item) {
    selectedId = item.id;
    form.reset();

    fields.title.value = item.title;
    fields.body.value = currentTab === "board"
      ? item.content || ""
      : item.description || "";

    ensureCategoryOption(item.category);
    fields.category.value = item.category || fields.category.options[0]?.value || "";
    fields.pinned.checked = Boolean(item.pinned);
    fields.projectCategory.value = item.projectCategory || "";
    fields.link.value = item.link || "";

    photos = (item.photos || [])
      .filter(photo => photo && (photo.blob instanceof Blob || photo.url))
      .map(photo => ({ ...photo }));

    dirty = false;
    editorHeading.textContent = "항목 수정";
    saveButton.textContent = "수정 저장";
    deleteButton.hidden = false;

    setMessage("");
    renderPhotos();
    renderList();
    updateControls();
  }

  /* ==================================================
     08. 관리 탭 전환
     목록을 읽는 데 성공한 뒤 실제 탭을 변경합니다.
     실패하면 기존 탭과 입력 내용을 유지합니다.
  ================================================== */

  function updateTabDisplay() {
    tabButtons.forEach(button => {
      const selected = mode === "content"
        ? button.dataset.tab === currentTab
        : button.dataset.tab === mode;

      button.classList.toggle("active", selected);
      button.setAttribute("aria-pressed", String(selected));
    });

    listHeading.textContent = `${TAB_NAMES[currentTab]} 목록`;

    document.querySelector("#body-label").textContent =
      currentTab === "board" ? "본문" : "설명";

    imageInput.multiple = currentTab !== "projects";

    document.querySelector("#image-label").textContent =
      currentTab === "board" ? "사진 첨부 (선택)" : "사진 선택";

    document.querySelector("#image-help").textContent =
      currentTab === "projects"
        ? "대표 이미지 한 장을 선택하세요. 사진 한 장당 최대 10MB·4천만 화소입니다."
        : "사진을 최대 20장까지 선택할 수 있습니다. 화살표로 순서를 바꾸세요. 사진 한 장당 최대 10MB·4천만 화소입니다.";

    updateControls();
  }

  async function switchTab(tab) {
    if (busy || !Object.hasOwn(TAB_NAMES, tab)) return;
    if (ready && tab === currentTab) return;
    if (!canLeaveEditor()) return;

    setBusy(true);

    try {
      // 실패할 수 있는 작업을 먼저 수행합니다.
      const nextItems = await readItems(tab);

      currentTab = tab;
      items = nextItems;
      ready = true;

      updateTabDisplay();
      resetEditor();
    } catch (error) {
      setMessage(
        `목록을 불러오지 못했습니다: ${errorText(error)}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  /* ==================================================
     09. 사진 파일 선택
     Projects는 한 장, Activities는 여러 장을 사용합니다.
  ================================================== */

  function handlePhotoSelection() {
    if (busy || !ready) return;

    const files = [...imageInput.files];
    imageInput.value = "";

    if (files.length === 0) return;

    const invalid = files.some(file =>
      !ALLOWED_PHOTO_TYPES.includes(file.type) ||
      file.size > MAX_PHOTO_SIZE
    );

    if (invalid) {
      setMessage(
        "JPG·PNG·WebP 형식의 10MB 이하 사진을 선택해주세요.",
        true
      );
      return;
    }

    if (currentTab !== "projects" && photos.length + files.length > 20) {
      setMessage("사진은 한 글에 최대 20장까지 등록할 수 있습니다.", true);
      return;
    }
    const selectedPhotos = files.map(file => ({
      name: file.name,
      blob: file
    }));

    if (currentTab === "projects") {
      photos = selectedPhotos.slice(0, 1);
    } else {
      photos.push(...selectedPhotos);
    }

    markDirty();
    renderPhotos();
  }

  /* ==================================================
     10. 등록·수정 저장
  ================================================== */

  function dateLabel(date) {
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0")
    ].join(".");
  }

  function buildItem() {
    const title = fields.title.value.trim();
    const body = fields.body.value.trim();

    if (!title || !body) {
      throw new Error("제목과 내용을 입력해주세요.");
    }

    const link = fields.link.value.trim();

    if (currentTab === "projects" && link) {
      let validLink = false;

      if (link.startsWith("/") && !link.startsWith("//")) {
        validLink = true;  // same-site path such as /analysis/
      } else {
        try {
          const url = new URL(link);
          validLink = ["https:", "http:"].includes(url.protocol);
        } catch {
          validLink = false;
        }
      }

      if (!validLink) {
        throw new Error(
          "프로젝트 링크는 http(s) 주소 또는 /로 시작하는 사이트 내부 경로로 입력해주세요."
        );
      }
    }

    const now = new Date();
    const existing = items.find(item => item.id === selectedId);

    const item = {
      id: selectedId,  // the server assigns ids to new items
      title,
      createdAt: existing?.createdAt ?? now.getTime(),
      updatedAt: existing?.updatedAt ?? now.getTime()
    };

    item.photos = photos.map(photo => ({ ...photo }));

    if (currentTab === "board") {
      item.content = body;
      item.category = fields.category.value;
      item.pinned = fields.pinned.checked;
      item.date = existing?.date || dateLabel(now);
    } else {
      item.description = body;

      if (currentTab === "projects") {
        item.projectCategory = fields.projectCategory.value.trim();
        item.link = link;
      }
    }

    return item;
  }

  async function saveItem(event) {
    event.preventDefault();
    if (busy || !ready) return;

    let item;

    try {
      item = buildItem();
    } catch (error) {
      setMessage(errorText(error), true);
      return;
    }

    setBusy(true);

    try {
      // Upload only new photos. Keep returned IDs if a later save fails.
      for (let index = 0; index < photos.length; index++) {
        if (photos[index].blob) photos[index] = await VodaAPI.upload(photos[index].blob);
      }
      item.photos = photos.map(photo => ({ ...photo }));
      item = await VodaAPI.save(currentTab, item, Boolean(selectedId));
      const nextItems = [...items.filter(saved => saved.id !== item.id), item];

      // 저장 성공 후 별도 재조회 실패가 저장 실패로 표시되지 않게 합니다.
      items = sortItems(nextItems);
      sessionExpired = false;
      editItem(item);
      setMessage("저장했습니다.");
      showToast(`'${item.title}' 글이 저장되어 홈페이지에 반영되었습니다.`, itemPageURL(currentTab, item));
    } catch (error) {
      if (error.status === 409 && await refreshSelected()) {
        setMessage("다른 곳에서 먼저 수정된 글입니다. 입력 내용은 그대로 있습니다. 지금 다시 저장하면 그 수정을 덮어씁니다.", true);
      } else {
        setMessage(
          `저장하지 못했습니다. 입력 내용은 유지됩니다. ${errorText(error)}`,
          true
        );
      }
    } finally {
      setBusy(false);
    }
  }

  // After a 409, take the server's updatedAt for the selected item but keep the form as typed.
  // Returns false when the item no longer exists on the server.
  async function refreshSelected() {
    if (!selectedId) return false;
    try {
      const fresh = await VodaAPI.get(currentTab, selectedId);
      items = sortItems([...items.filter(saved => saved.id !== fresh.id), fresh]);
      return true;
    } catch {
      return false;
    }
  }

  /* ==================================================
     11. 항목 삭제
  ================================================== */

  async function deleteItem() {
    if (busy || !ready || !selectedId) return;

    const prompt = dirty
      ? "저장하지 않은 변경사항이 있습니다. 변경사항과 선택한 항목을 삭제할까요?"
      : "선택한 항목을 삭제할까요?";

    if (!window.confirm(prompt)) return;

    setBusy(true);

    try {
      const selected = items.find(item => item.id === selectedId);
      await VodaAPI.remove(currentTab, selected);
      const nextItems = items.filter(item => item.id !== selectedId);

      items = sortItems(nextItems);
      resetEditor();
      setMessage("삭제했습니다.");
      showToast("글이 삭제되어 홈페이지에서도 사라졌습니다.", itemPageURL(currentTab, null));
    } catch (error) {
      if (error.status === 409 && await refreshSelected()) {
        setMessage("다른 곳에서 먼저 수정된 글입니다. 최신 상태를 확인한 뒤 다시 삭제해주세요.", true);
      } else {
        setMessage(
          `삭제하지 못했습니다: ${errorText(error)}`,
          true
        );
      }
    } finally {
      setBusy(false);
    }
  }

  /* ==================================================
     11-1. 사이트 설정: 상단 메뉴, 게시판 분류(탭), 검색 노출
  ================================================== */

  function setSettingsMessage(text, isError = false) {
    settingsMessage.textContent = text;
    settingsMessage.classList.toggle("error", isError);
    settingsMessage.setAttribute("role", isError ? "alert" : "status");
  }

  function markSettingsDirty() {
    if (settingsDirty) return;
    settingsDirty = true;
    setSettingsMessage("변경사항이 있습니다. 설정 저장 버튼을 눌러주세요.");
  }

  function newId(prefix) {
    return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function fillCategorySelect(categories) {
    const select = fields.category;
    const current = select.value;
    select.replaceChildren(...categories.map(category => new Option(category.label, category.id)));
    if (categories.some(category => category.id === current)) select.value = current;
  }

  // A post may still carry a category that no longer exists; keep it selectable so it is not silently changed.
  function ensureCategoryOption(id) {
    if (!id || [...fields.category.options].some(option => option.value === id)) return;
    fields.category.append(new Option(`${id} (삭제된 분류)`, id));
  }

  function textInput(value, label, maxLength, onInput, onDirty = markSettingsDirty) {
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.maxLength = maxLength;
    input.setAttribute("aria-label", label);
    input.addEventListener("input", () => {
      onInput(input.value);
      onDirty();
    });
    return input;
  }

  function rowButton(text, label, onClick, { unavailable = false, danger = false } = {}) {
    const button = makeElement("button", danger ? "danger" : "", text);
    button.type = "button";
    button.setAttribute("aria-label", label);
    button.dataset.unavailable = String(unavailable);
    button.disabled = busy || unavailable;
    button.addEventListener("click", onClick);
    return button;
  }

  function moveEntry(entries, index, direction) {
    const target = index + direction;
    if (target < 0 || target >= entries.length) return;
    [entries[index], entries[target]] = [entries[target], entries[index]];
    markSettingsDirty();
    renderSettings();
  }

  function renderSettings() {
    navRows.replaceChildren();
    draft.nav.forEach((item, index) => {
      const builtin = BUILTIN_NAV.has(item.id);
      const name = item.label || `${index + 1}번 메뉴`;
      const li = makeElement("li", "settings-row");
      const label = textInput(item.label, `${index + 1}번 메뉴 이름`, 30, value => { item.label = value; });
      const href = textInput(item.href, `${index + 1}번 메뉴 주소`, 2000, value => { item.href = value; });
      if (builtin) {
        href.readOnly = true;
        href.title = "기본 페이지 주소는 바꿀 수 없습니다.";
      }

      const visible = document.createElement("label");
      visible.className = "checkbox-field";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = item.visible !== false;
      checkbox.addEventListener("change", () => {
        item.visible = checkbox.checked;
        markSettingsDirty();
      });
      visible.append(checkbox, "표시");

      const actions = makeElement("div", "row-actions");
      actions.append(
        rowButton("↑", `${name} 위로`, () => moveEntry(draft.nav, index, -1), { unavailable: index === 0 }),
        rowButton("↓", `${name} 아래로`, () => moveEntry(draft.nav, index, 1), { unavailable: index === draft.nav.length - 1 }),
        rowButton("삭제", `${name} 삭제`, () => {
          draft.nav.splice(index, 1);
          markSettingsDirty();
          renderSettings();
        }, { unavailable: builtin, danger: true })
      );
      li.append(label, href, visible, actions);
      navRows.append(li);
    });

    categoryRows.replaceChildren();
    draft.categories.forEach((category, index) => {
      const name = category.label || `${index + 1}번 분류`;
      const li = makeElement("li", "settings-row category-row");
      const label = textInput(category.label, `${index + 1}번 분류 이름`, 20, value => { category.label = value; });
      const id = makeElement("span", "row-id", `ID: ${category.id}`);
      const href = `/board?category=${category.id}`;
      const actions = makeElement("div", "row-actions");
      actions.append(
        rowButton("↑", `${name} 위로`, () => moveEntry(draft.categories, index, -1), { unavailable: index === 0 }),
        rowButton("↓", `${name} 아래로`, () => moveEntry(draft.categories, index, 1), { unavailable: index === draft.categories.length - 1 }),
        rowButton("메뉴에 추가", `${name} 게시판을 상단 메뉴에 추가`, () => {
          if (draft.nav.length >= 15) {
            setSettingsMessage("상단 메뉴는 최대 15개까지 만들 수 있습니다.", true);
            return;
          }
          draft.nav.push({ id: newId("menu"), label: category.label || "게시판", href, visible: true });
          markSettingsDirty();
          renderSettings();
        }, { unavailable: draft.nav.some(item => item.href === href) }),
        rowButton("삭제", `${name} 삭제`, () => {
          if (draft.categories.length <= 1) {
            setSettingsMessage("게시판 분류는 하나 이상 있어야 합니다.", true);
            return;
          }
          draft.categories.splice(index, 1);
          markSettingsDirty();
          renderSettings();
        }, { danger: true })
      );
      li.append(label, id, actions);
      categoryRows.append(li);
    });
  }

  function loadDraft(value) {
    draft = {
      nav: value.nav.map(item => ({ ...item })),
      categories: value.categories.map(category => ({ ...category })),
      updatedAt: value.updatedAt
    };
    settingsForm.elements.siteDescription.value = value.siteDescription || "";
    settingsForm.elements.googleVerification.value = value.googleVerification || "";
    settingsForm.elements.naverVerification.value = value.naverVerification || "";
    document.querySelector("#sitemap-url").textContent = `${location.origin}/sitemap.xml`;
    settingsDirty = false;
    renderSettings();
  }

  // Search Console shows a whole <meta> tag; accept it as pasted and keep only the content value.
  function verificationCode(raw) {
    const text = raw.trim();
    const match = text.match(/content\s*=\s*["']([^"']*)["']/i);
    return (match ? match[1] : text).trim();
  }

  // Full-width panels that replace the list/editor layout.
  const PANELS = {
    settings: {
      element: settingsPanel,
      load: async () => loadDraft(await VodaAPI.request("/api/settings")),
      message: (...args) => setSettingsMessage(...args)
    },
    apply: {
      element: applyPanel,
      load: async () => loadApply(await VodaAPI.applyPage()),
      message: (...args) => setApplyMessage(...args)
    }
  };

  function panelDirty() {
    return settingsDirty || applyDirty;
  }

  function confirmLeavePanel() {
    return !panelDirty() ||
      window.confirm("저장하지 않은 변경사항이 있습니다. 저장하지 않고 이동할까요?");
  }

  function showPanel(name) {
    contentLayout.hidden = name !== "content";
    for (const [key, panel] of Object.entries(PANELS)) panel.element.hidden = key !== name;
  }

  async function openPanel(name) {
    if (busy || mode === name) return;
    if (mode === "content" ? !canLeaveEditor() : !confirmLeavePanel()) return;
    setBusy(true);
    try {
      await PANELS[name].load();
      settingsDirty = false;
      applyDirty = false;
      if (mode === "content") resetEditor();
      mode = name;
      showPanel(name);
      PANELS[name].message("");
      updateTabDisplay();
    } catch (error) {
      const report = mode === "content" ? setMessage : PANELS[mode].message;
      report(`불러오지 못했습니다: ${errorText(error)}`, true);
    } finally {
      setBusy(false);
    }
  }

  function leavePanel(tab) {
    if (!confirmLeavePanel()) return;
    mode = "content";
    settingsDirty = false;
    applyDirty = false;
    showPanel("content");
    if (tab === currentTab) updateTabDisplay();
    else switchTab(tab);
  }

  /* ==================================================
     11-2. Apply 페이지 (모집 상태, 안내 문구, 버튼, 포스터)
  ================================================== */

  function setApplyMessage(text, isError = false) {
    applyMessage.textContent = text;
    applyMessage.classList.toggle("error", isError);
    applyMessage.setAttribute("role", isError ? "alert" : "status");
  }

  function markApplyDirty() {
    if (applyDirty) return;
    applyDirty = true;
    setApplyMessage("변경사항이 있습니다. Apply 페이지 저장 버튼을 눌러주세요.");
  }

  function renderApplyButtons() {
    applyButtonRows.replaceChildren();
    applyDraft.buttons.forEach((button, index) => {
      const name = button.label || `${index + 1}번 버튼`;
      const li = makeElement("li", "settings-row");
      const label = textInput(button.label, `${index + 1}번 버튼 이름`, 40, value => { button.label = value; }, markApplyDirty);
      const href = textInput(button.href, `${index + 1}번 버튼 주소`, 2000, value => { button.href = value; }, markApplyDirty);
      href.placeholder = "https://forms.gle/... 또는 /board";

      const primary = document.createElement("label");
      primary.className = "checkbox-field";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(button.primary);
      checkbox.addEventListener("change", () => {
        button.primary = checkbox.checked;
        markApplyDirty();
      });
      primary.append(checkbox, "강조");

      const actions = makeElement("div", "row-actions");
      const move = direction => {
        const target = index + direction;
        [applyDraft.buttons[index], applyDraft.buttons[target]] = [applyDraft.buttons[target], applyDraft.buttons[index]];
        markApplyDirty();
        renderApplyButtons();
      };
      actions.append(
        rowButton("↑", `${name} 위로`, () => move(-1), { unavailable: index === 0 }),
        rowButton("↓", `${name} 아래로`, () => move(1), { unavailable: index === applyDraft.buttons.length - 1 }),
        rowButton("삭제", `${name} 삭제`, () => {
          applyDraft.buttons.splice(index, 1);
          markApplyDirty();
          renderApplyButtons();
        }, { danger: true })
      );
      li.append(label, href, primary, actions);
      applyButtonRows.append(li);
    });
    document.querySelector("#add-apply-button").dataset.unavailable = String(applyDraft.buttons.length >= 4);
    updateControls();
  }

  function renderApplyPhoto() {
    if (applyPhotoURL) URL.revokeObjectURL(applyPhotoURL);
    applyPhotoURL = null;
    applyPhotoPreview.replaceChildren();
    if (!applyPhoto) return;
    const card = makeElement("div", "image-card");
    const img = document.createElement("img");
    if (applyPhoto.blob) applyPhotoURL = URL.createObjectURL(applyPhoto.blob);
    img.src = applyPhotoURL || applyPhoto.url;
    img.alt = "Apply 페이지 안내 이미지";
    const remove = makeElement("button", "", "이미지 빼기");
    remove.type = "button";
    remove.addEventListener("click", () => {
      applyPhoto = null;
      markApplyDirty();
      renderApplyPhoto();
    });
    const controls = makeElement("div", "image-controls");
    controls.append(remove);
    card.append(img, makeElement("p", "", applyPhoto.name || ""), controls);
    applyPhotoPreview.append(card);
    updateControls();
  }

  function loadApply(page) {
    applyDraft = {
      buttons: (page.buttons || []).map(button => ({ ...button })),
      updatedAt: page.updatedAt
    };
    applyForm.elements.open.value = page.open ? "true" : "false";
    applyForm.elements.status.value = page.status || "";
    applyForm.elements.heading.value = page.heading || "";
    applyForm.elements.pageBody.value = page.body || "";
    applyPhoto = page.photo ? { ...page.photo } : null;
    applyDirty = false;
    renderApplyButtons();
    renderApplyPhoto();
  }

  async function saveApply(event) {
    event.preventDefault();
    if (busy) return;
    const body = {
      open: applyForm.elements.open.value === "true",
      status: applyForm.elements.status.value.trim(),
      heading: applyForm.elements.heading.value.trim(),
      body: applyForm.elements.pageBody.value.trim(),
      buttons: applyDraft.buttons.map(({ label, href, primary }) => ({ label: label.trim(), href: href.trim(), primary: Boolean(primary) })),
      updatedAt: applyDraft.updatedAt
    };
    if (!body.status || !body.heading) {
      setApplyMessage("모집 상태 문구와 제목을 입력해주세요.", true);
      return;
    }
    if (body.buttons.some(button => !button.label || !button.href)) {
      setApplyMessage("버튼 이름과 주소를 모두 입력해주세요.", true);
      return;
    }
    setBusy(true);
    try {
      if (applyPhoto?.blob) applyPhoto = await VodaAPI.upload(applyPhoto.blob);
      body.photo = applyPhoto ? { id: applyPhoto.id } : null;
      loadApply(await VodaAPI.saveApplyPage(body));
      setApplyMessage("저장했습니다. 방문자 화면에 바로 반영됩니다.");
      showToast("Apply 페이지가 저장되어 홈페이지에 반영되었습니다.", "/apply");
    } catch (error) {
      const stale = error.status === 409;
      setApplyMessage(
        stale
          ? "다른 곳에서 Apply 페이지가 먼저 바뀌었습니다. 이 페이지를 새로고침한 뒤 다시 수정해주세요."
          : `저장하지 못했습니다. 입력 내용은 유지됩니다. ${errorText(error)}`,
        true
      );
    } finally {
      setBusy(false);
    }
  }

  document.querySelector("#add-apply-button").addEventListener("click", () => {
    if (applyDraft.buttons.length >= 4) return;
    applyDraft.buttons.push({ label: "", href: "", primary: applyDraft.buttons.length === 0 });
    markApplyDirty();
    renderApplyButtons();
    applyButtonRows.lastElementChild?.querySelector("input")?.focus();
  });

  applyPhotoInput.addEventListener("change", () => {
    const file = applyPhotoInput.files[0];
    applyPhotoInput.value = "";
    if (!file || busy) return;
    if (!ALLOWED_PHOTO_TYPES.includes(file.type) || file.size > MAX_PHOTO_SIZE) {
      setApplyMessage("JPG·PNG·WebP 형식의 10MB 이하 이미지를 선택해주세요.", true);
      return;
    }
    applyPhoto = { name: file.name, blob: file };
    markApplyDirty();
    renderApplyPhoto();
  });

  // Switching the status radio also swaps the label while it is still one of the defaults.
  for (const radio of applyForm.querySelectorAll("[name=open]")) {
    radio.addEventListener("change", () => {
      const status = applyForm.elements.status;
      if (["모집 중", "모집 종료", ""].includes(status.value.trim())) {
        status.value = radio.value === "true" ? "모집 중" : "모집 종료";
      }
    });
  }
  applyForm.addEventListener("input", event => {
    if (event.target !== applyPhotoInput && !event.target.closest("#apply-button-rows")) markApplyDirty();
  });
  applyForm.addEventListener("change", event => {
    if (event.target.name === "open") markApplyDirty();
  });
  applyForm.addEventListener("submit", saveApply);

  async function saveSettings(event) {
    event.preventDefault();
    if (busy) return;
    const body = {
      nav: draft.nav.map(({ id, label, href, visible }) => ({ id, label: label.trim(), href: href.trim(), visible: visible !== false })),
      categories: draft.categories.map(({ id, label }) => ({ id, label: label.trim() })),
      siteDescription: settingsForm.elements.siteDescription.value.trim(),
      googleVerification: verificationCode(settingsForm.elements.googleVerification.value),
      naverVerification: verificationCode(settingsForm.elements.naverVerification.value),
      updatedAt: draft.updatedAt
    };
    if (body.nav.some(item => !item.label || !item.href) || body.categories.some(category => !category.label)) {
      setSettingsMessage("메뉴 이름·주소와 분류 이름을 모두 입력해주세요.", true);
      return;
    }
    if (!body.nav.some(item => item.visible)) {
      setSettingsMessage("상단 메뉴를 하나 이상 표시해주세요.", true);
      return;
    }
    setBusy(true);
    try {
      const saved = await VodaAPI.saveSettings(body);
      loadDraft(saved);
      fillCategorySelect(saved.categories);
      setSettingsMessage("설정을 저장했습니다. 방문자 화면을 새로고침하면 반영됩니다.");
      showToast("메뉴·게시판·검색 설정이 저장되어 홈페이지에 반영되었습니다.", "/");
    } catch (error) {
      const stale = error.status === 409 && error.message.includes("먼저 수정");
      setSettingsMessage(
        stale
          ? "다른 곳에서 설정이 먼저 바뀌었습니다. 이 페이지를 새로고침한 뒤 다시 수정해주세요."
          : `저장하지 못했습니다. 입력 내용은 유지됩니다. ${errorText(error)}`,
        true
      );
    } finally {
      setBusy(false);
      renderSettings();
    }
  }

  document.querySelector("#add-nav-button").addEventListener("click", () => {
    if (draft.nav.length >= 15) {
      setSettingsMessage("상단 메뉴는 최대 15개까지 만들 수 있습니다.", true);
      return;
    }
    draft.nav.push({ id: newId("menu"), label: "새 메뉴", href: "/", visible: true });
    markSettingsDirty();
    renderSettings();
    navRows.lastElementChild?.querySelector("input")?.focus();
  });

  document.querySelector("#add-category-button").addEventListener("click", () => {
    if (draft.categories.length >= 20) {
      setSettingsMessage("게시판 분류는 최대 20개까지 만들 수 있습니다.", true);
      return;
    }
    draft.categories.push({ id: newId("cat"), label: "새 분류" });
    markSettingsDirty();
    renderSettings();
    categoryRows.lastElementChild?.querySelector("input")?.focus();
  });

  for (const name of ["siteDescription", "googleVerification", "naverVerification"]) {
    settingsForm.elements[name].addEventListener("input", markSettingsDirty);
  }
  settingsForm.addEventListener("submit", saveSettings);

  /* ==================================================
     12. 이벤트 연결과 초기 실행
  ================================================== */

  tabButtons.forEach(button => {
    button.addEventListener("click", () => {
      const tab = button.dataset.tab;
      if (Object.hasOwn(PANELS, tab)) openPanel(tab);
      else if (mode !== "content") leavePanel(tab);
      else switchTab(tab);
    });
  });

  newButton.addEventListener("click", () => {
    if (busy || !ready || !canLeaveEditor()) return;
    resetEditor();
  });

  // 글자 입력과 체크박스·분류 선택을 변경사항으로 인식합니다.
  form.addEventListener("input", event => {
    if (event.target === imageInput) return;
    markDirty();
  });

  form.addEventListener("change", event => {
    if (event.target === imageInput) return;
    markDirty();
  });

  imageInput.addEventListener("change", handlePhotoSelection);
  form.addEventListener("submit", saveItem);
  deleteButton.addEventListener("click", deleteItem);

  // 새로고침·탭 닫기·다른 페이지 이동 시 브라우저 기본 확인창
  window.addEventListener("beforeunload", event => {
    if (!dirty && !busy && !panelDirty()) return;

    event.preventDefault();
    event.returnValue = "";
  });

  // 뒤로가기로 복원될 화면에서는 미리보기 주소를 유지합니다.
  window.addEventListener("pagehide", event => {
    if (!event.persisted) releasePreviewURLs();
  });

  const loginPanel = document.querySelector('#login-panel');
  const workspace = document.querySelector('#admin-workspace');
  const loginForm = document.querySelector('#login-form');
  const loginMessage = document.querySelector('#login-message');
  const logoutButton = document.querySelector('#logout-button');
  function showLogin() {
    workspace.hidden = true;
    logoutButton.hidden = true;
    loginPanel.hidden = false;
    ready = false;
  }
  async function openWorkspace() {
    const user = await VodaAPI.request('/api/auth/me');
    document.querySelector('#admin-account').textContent = user.username;
    loginPanel.hidden = true;
    workspace.hidden = false;
    logoutButton.hidden = false;
    try {
      fillCategorySelect((await VodaAPI.request('/api/settings')).categories);
    } catch {
      fillCategorySelect(DEFAULT_CATEGORIES);
    }
    updateTabDisplay();
    await switchTab(currentTab);
  }
  loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = loginForm.querySelector('button');
    button.disabled = true;
    loginMessage.textContent = '로그인 중입니다.';
    try {
      await VodaAPI.request('/api/auth/login', {method: 'POST', body: JSON.stringify({
        username: loginForm.elements.username.value,
        password: loginForm.elements.password.value
      })});
      loginForm.elements.password.value = '';
      loginMessage.textContent = '';
      await openWorkspace();
    } catch (error) { loginMessage.textContent = error.message; }
    finally { button.disabled = false; }
  });
  logoutButton.addEventListener('click', async () => {
    if (busy || !canLeaveEditor()) return;
    if (panelDirty() && !window.confirm('저장하지 않은 변경사항이 있습니다. 로그아웃할까요?')) return;
    try {
      await VodaAPI.request('/api/auth/logout', {method: 'POST'});
      dirty = false;
      settingsDirty = false;
      applyDirty = false;
      location.reload();
    } catch (error) { setMessage(error.message, true); }
  });
  window.addEventListener('voda-session-expired', () => {
    // The session cookie is shared by all tabs: logging in from a new tab
    // makes the next save from this tab succeed, and the unsaved form stays here.
    if (workspace.hidden) return;
    sessionExpired = true;
    setMessage('로그인이 만료되었습니다. 이 탭은 닫지 말고, 새 탭에서 /admin 에 로그인한 뒤 여기서 다시 저장해주세요.', true);
  });
  updateTabDisplay();
  openWorkspace().catch(error => {
    showLogin();
    loginMessage.textContent = error.status === 401 ? '' : '서버 연결을 확인해주세요. ' + error.message;
  });
})();
