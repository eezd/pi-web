import assert from "node:assert/strict";
import test from "node:test";
import { POWERLEVEL10K_COLORS } from "./powerlevel10k.mjs";
import {
  getTerminalXtermTheme,
  nextTerminalThemePreference,
  parseTerminalThemePreference,
  TERMINAL_THEME_DEFAULT,
  TERMINAL_XTERM_THEMES,
} from "./terminal-theme.ts";

test("the terminal follows the app by default and parses only valid choices", () => {
  assert.equal(TERMINAL_THEME_DEFAULT, "auto");
  assert.equal(parseTerminalThemePreference("auto"), "auto");
  assert.equal(parseTerminalThemePreference("light"), "light");
  assert.equal(parseTerminalThemePreference("dark"), "dark");
  assert.equal(parseTerminalThemePreference(null), "auto");
  assert.equal(parseTerminalThemePreference("pine"), "auto");
});

test("the terminal theme button cycles app, light and dark", () => {
  assert.equal(nextTerminalThemePreference("auto"), "light");
  assert.equal(nextTerminalThemePreference("light"), "dark");
  assert.equal(nextTerminalThemePreference("dark"), "auto");
});

test("Powerlevel10k follows the app palette while an explicit light terminal keeps its colors", () => {
  assert.equal(getTerminalXtermTheme("dark", "powerlevel10k"), POWERLEVEL10K_COLORS);
  assert.equal(getTerminalXtermTheme("light", "powerlevel10k"), TERMINAL_XTERM_THEMES.light);
  assert.equal(getTerminalXtermTheme("dark", "pine"), TERMINAL_XTERM_THEMES.dark);
});

test("both terminal palettes define every ANSI color", () => {
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
  for (const theme of Object.values(TERMINAL_XTERM_THEMES)) {
    for (const name of names) {
      assert.match(theme[name], /^#[0-9a-f]{6}$/);
      assert.match(theme[`bright${name[0].toUpperCase()}${name.slice(1)}`], /^#[0-9a-f]{6}$/);
    }
  }
});
