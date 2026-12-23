"use strict";

// The search box goes through the same address handling as the omnibox (search vs. URL).
document.getElementById("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("search-input").value.trim();
  if (!input) return;
  window.gordianSettings.navigate(input).catch((err) => {
    console.error("New tab navigation failed", err);
  });
});
