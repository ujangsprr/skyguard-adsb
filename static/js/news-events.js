(() => {
  function setup({ fetchNews, state, closeDetail }) {
    const newsDrawer = document.getElementById("newsDrawer");
    const btnOpenNews = document.getElementById("btnOpenNews");
    const tickerPill = document.getElementById("newsTickerPill");
    const btnCloseNews = document.getElementById("btnCloseNewsDrawer");
    const btnNewsRefresh = document.getElementById("btnNewsRefresh");
    const searchInput = document.getElementById("newsSearchInput");
    const btnClearSearch = document.getElementById("btnClearNewsSearch");
    const catPills = document.querySelectorAll(".news-cat-btn");
    const regionBtns = document.querySelectorAll(".news-region-btn");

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
      btnNewsRefresh.addEventListener("click", () => fetchNews(state.category, state.query, state.page, true, state.region));
    }

    regionBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextRegion = btn.dataset.region === "intl" ? "intl" : "id";
        if (state.region === nextRegion && state.hasLoadedOnce) return;
        regionBtns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", active ? "true" : "false");
        });
        if (searchInput) {
          searchInput.placeholder = nextRegion === "intl"
            ? "Search global airspace, fighter jet, drone, satellite, GEOINT, earthquake..."
            : "Cari ruang udara, pesawat, drone, satelit, geospasial, gempa...";
        }
        state.page = 1;
        fetchNews(state.category, state.query, 1, false, nextRegion);
      });
    });

    catPills.forEach((pill) => {
      pill.addEventListener("click", () => {
        catPills.forEach((item) => item.classList.remove("active"));
        pill.classList.add("active");
        state.page = 1;
        fetchNews(pill.dataset.category || "all", state.query, 1, false, state.region);
      });
    });

    if (searchInput) {
      searchInput.addEventListener("input", (event) => {
        const value = event.target.value;
        if (btnClearSearch) btnClearSearch.style.display = value ? "inline-block" : "none";
        clearTimeout(state.searchDebounce);
        state.searchDebounce = setTimeout(() => {
          state.page = 1;
          fetchNews(state.category, value, 1, false, state.region);
        }, 400);
      });
      searchInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          clearTimeout(state.searchDebounce);
          state.page = 1;
          fetchNews(state.category, searchInput.value, 1, false, state.region);
        }
      });
    }

    if (btnClearSearch) {
      btnClearSearch.addEventListener("click", () => {
        if (searchInput) searchInput.value = "";
        btnClearSearch.style.display = "none";
        state.page = 1;
        fetchNews(state.category, "", 1, false, state.region);
      });
    }

    const prevBtn = document.getElementById("btnNewsPrevPage");
    const nextBtn = document.getElementById("btnNewsNextPage");
    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        if (state.page > 1) fetchNews(state.category, state.query, state.page - 1, false, state.region);
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener("click", () => {
        if (state.page < state.totalPages) fetchNews(state.category, state.query, state.page + 1, false, state.region);
      });
    }

    document.getElementById("btnCloseNewsDetailModal")?.addEventListener("click", closeDetail);
    document.getElementById("btnCloseNewsDetailModal2")?.addEventListener("click", closeDetail);

    const detailBackdrop = document.getElementById("newsDetailBackdrop");
    detailBackdrop?.addEventListener("click", (event) => {
      if (event.target === detailBackdrop) closeDetail();
    });

    window.skyguardNewsRetry = () => fetchNews(state.category, state.query, state.page, true, state.region);
    setTimeout(() => fetchNews("all", "", 1, false, state.region), 1500);
    setInterval(() => {
      if (!state.query) {
        fetchNews(state.category, "", 1, true, state.region);
      }
    }, 300000);
  }

  window.SkyGuardNewsEvents = { setup };
})();
