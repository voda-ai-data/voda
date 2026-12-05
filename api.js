/* Same-origin API client. Run the site through start.sh / start.bat, not file://. */
window.VodaAPI = (() => {
  const TIMEOUT_MS = 20000;
  const UPLOAD_TIMEOUT_MS = 120000;

  function describe(status, detail) {
    if (typeof detail === "string") return detail;
    // FastAPI validation errors arrive as [{loc, msg}, ...].
    if (Array.isArray(detail) && detail.length) {
      return "입력값을 확인해주세요: " + detail.map(d => (d.loc || []).slice(1).join(".") || d.msg).join(", ");
    }
    if (status === 413) return "파일이 너무 큽니다.";
    if (status >= 500) return `서버에 문제가 생겼습니다 (${status}). 잠시 후 다시 시도해주세요.`;
    return `요청에 실패했습니다 (${status}).`;
  }

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.method && options.method !== "GET") headers.set("X-Voda-Request", "1");
    if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
    let response;
    try {
      response = await fetch(path, {
        ...options,
        headers,
        credentials: "same-origin",
        signal: AbortSignal.timeout(options.timeout || TIMEOUT_MS)
      });
    } catch (error) {
      const message = error.name === "TimeoutError"
        ? "서버 응답이 너무 늦습니다. 네트워크를 확인해주세요."
        : "서버에 연결할 수 없습니다.";
      throw Object.assign(new Error(message), {status: 0});
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = Object.assign(new Error(describe(response.status, data?.detail)), {status: response.status});
      if (response.status === 401 && !path.endsWith("/login")) window.dispatchEvent(new Event("voda-session-expired"));
      throw error;
    }
    return data;
  }

  // Navigation menu and board categories, shared by every visitor page; fetched once per page load.
  let settingsPromise = null;

  return {
    request,
    settings() {
      if (!settingsPromise) {
        settingsPromise = request("/api/settings").catch(error => {
          settingsPromise = null;
          throw error;
        });
      }
      return settingsPromise;
    },
    saveSettings(settings) {
      settingsPromise = null;
      return request("/api/settings", {method: "PUT", body: JSON.stringify(settings)});
    },
    applyPage: () => request("/api/pages/apply"),
    saveApplyPage(page) {
      return request("/api/pages/apply", {method: "PUT", body: JSON.stringify(page)});
    },
    list: kind => request(`/api/content/${kind}`),
    get: (kind, id) => request(`/api/content/${kind}/${encodeURIComponent(id)}`),
    async save(kind, item, editing) {
      const body = {title: item.title, photos: (item.photos || []).map(photo => ({id: photo.id}))};
      if (kind === "board") Object.assign(body, {content: item.content, category: item.category, pinned: item.pinned});
      else {
        body.description = item.description;
        if (kind === "projects") Object.assign(body, {projectCategory: item.projectCategory, link: item.link});
      }
      if (editing) body.updatedAt = item.updatedAt;
      return request(`/api/content/${kind}${editing ? "/" + encodeURIComponent(item.id) : ""}`, {
        method: editing ? "PUT" : "POST", body: JSON.stringify(body)
      });
    },
    remove: (kind, item) => request(
      `/api/content/${kind}/${encodeURIComponent(item.id)}?updatedAt=${encodeURIComponent(item.updatedAt)}`,
      {method: "DELETE"}
    ),
    async upload(blob) {
      const form = new FormData();
      form.append("file", blob, blob.name || "photo.png");
      return request("/api/photos", {method: "POST", body: form, timeout: UPLOAD_TIMEOUT_MS});
    }
  };
})();
