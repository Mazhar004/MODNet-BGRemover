// Set the palette before the stylesheet loads, even when storage is blocked.
(() => {
  const root = document.documentElement;
  const system = matchMedia("(prefers-color-scheme: dark)");
  let choice;
  try { choice = localStorage.getItem("modnet-theme"); } catch {}
  function apply() {
    const dark = choice === "dark" || (choice !== "light" && system.matches);
    root.dataset.theme = dark ? "dark" : "light";
    const toggle = document.getElementById("theme");
    if (toggle) {
      toggle.title = dark ? "Switch to light theme" : "Switch to dark theme";
      toggle.setAttribute("aria-label", toggle.title);
    }
  }
  apply();
  system.addEventListener("change", apply);
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.getElementById("theme").onclick = () => {
      choice = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("modnet-theme", choice); } catch {}
      apply();
    };
  });
})();
