(() => {
  function readChoice() {
    try {
      return globalThis.localStorage.getItem("cairn.ui.theme");
    } catch {
      return null;
    }
  }

  try {
    const choice = readChoice();
    const { document } = globalThis;
    if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
    const dark = choice === "dark" || (choice !== "light" && globalThis.matchMedia("(prefers-color-scheme: dark)").matches);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#131315" : "#f7f7f6");
  } catch {
    return;
  }
})();
