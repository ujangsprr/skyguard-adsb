(() => {
  function setup({ fetchNews, state, openConfig, closeConfig, saveKey, closeDetail }) {
    const newsDrawer = document.getElementById("newsDrawer");
    const btnOpenNews = document.getElementById("btnOpenNews");
    const tickerPill = document.getElementById("newsTickerPill");
    const btnCloseNews = document.getElementById("btnCloseNewsDrawer");
    const btnNewsRefresh = document.getElementById("btnNewsRefresh");
    const btnNewsConfig = document.getElementById("btnNewsConfig");
    const searchInput = document.getElementById("newsSearchInput");
    const btnClearSearch = document.getElementById("btnClearNewsSearch");
    const catPills = document.querySelectorAll(".news-cat-btn");

    function openDrawer() {
      if (newsDrawer) newsDrawer.classList.add("open");
      if (!state.hasLoadedOnce) fetchNews();
    }

    if (btnOpenNews) btnOpenNews.addEventListener("click", openDrawer);
    if (tickerPill) tickerPill.addEventListener("click", openDrawer);
    if (btnCloseNews) {
      btnCloseNews.addEventListener("click", () => newsDrawer?.classList.remove("open"));
    }
    if (btnNewsRefresh) {
      btnNewsRefresh.addEventListener("click", () => fetchNews(state.category, state.query, state.page, true));
    }

    catPills.forEach((pill) => {
      pill.addEventListener("click", () => {
        catPills.forEach((item) => item.classList.remove("active"));
        pill.classList.add("active");
        state.page = 1;
        fetchNews(pill.dataset.category || "all", state.query, 1);
      });
    });

    if (searchInput) {
      searchInput.addEventListener("input", (event) => {
        const value = event.target.value;
        if (btnClearSearch) btnClearSearch.style.display = value ? "inline-block" : "none";
        clearTimeout(state.searchDebounce);
        state.searchDebounce = setTimeout(() => {
          state.page = 1;
          fetchNews(state.category, value, 1);
        }, 400);
      });
      searchInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          clearTimeout(state.searchDebounce);
          state.page = 1;
          fetchNews(state.category, searchInput.value, 1);
        }
      });
    }

    if (btnClearSearch) {
      btnClearSearch.addEventListener("click", () => {
        if (searchInput) searchInput.value = "";
        btnClearSearch.style.display = "none";
        state.page = 1;
        fetchNews(state.category, "", 1);
      });
    }

    const prevBtn = document.getElementById("btnNewsPrevPage");
    const nextBtn = document.getElementById("btnNewsNextPage");
    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        if (state.page > 1) fetchNews(state.category, state.query, state.page - 1);
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener("click", () => {
        if (state.page < state.totalPages) fetchNews(state.category, state.query, state.page + 1);
      });
    }

    if (btnNewsConfig) btnNewsConfig.addEventListener("click", openConfig);
    document.getElementById("btnCloseNewsConfigModal")?.addEventListener("click", closeConfig);
    document.getElementById("btnCancelRapidApiKey")?.addEventListener("click", closeConfig);
    document.getElementById("btnSaveRapidApiKey")?.addEventListener("click", saveKey);

    const toggleVisBtn = document.getElementById("btnToggleKeyVis");
    const keyInput = document.getElementById("inputRapidApiKey");
    if (toggleVisBtn && keyInput) {
      toggleVisBtn.addEventListener("click", () => {
        keyInput.type = keyInput.type === "password" ? "text" : "password";
      });
    }

    document.getElementById("btnCloseNewsDetailModal")?.addEventListener("click", closeDetail);
    document.getElementById("btnCloseNewsDetailModal2")?.addEventListener("click", closeDetail);

    const detailBackdrop = document.getElementById("newsDetailBackdrop");
    const configBackdrop = document.getElementById("newsConfigBackdrop");
    detailBackdrop?.addEventListener("click", (event) => {
      if (event.target === detailBackdrop) closeDetail();
    });
    configBackdrop?.addEventListener("click", (event) => {
      if (event.target === configBackdrop) closeConfig();
    });

    window.skyguardNewsRetry = () => fetchNews(state.category, state.query, state.page, true);
    setTimeout(() => fetchNews("all", "", 1, false), 1500);
    setInterval(() => {
      if (!state.query) {
        fetchNews(state.category, "", 1, true);
      }
    }, 300000);
  }

  window.SkyGuardNewsEvents = { setup };
})();
