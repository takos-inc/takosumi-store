(function () {
  try {
    var t = localStorage.getItem("tcs.theme");
    if (t === "light" || t === "dark") {
      document.documentElement.dataset.theme = t;
      var c = t === "light" ? "#f7f7f8" : "#0a0a0a";
      document
        .querySelectorAll('meta[name="theme-color"]')
        .forEach(function (m) {
          m.setAttribute("content", c);
        });
    }
  } catch (e) {}
})();
