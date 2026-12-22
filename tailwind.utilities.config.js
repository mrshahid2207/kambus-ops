// Builds app/src/main/assets/kambus-utilities.css: the Tailwind utility classes
// the screens use that the hand-maintained kambus.css does not define.
// kambus.css is loaded first and is never regenerated; every class it already
// defines is left out here (blocklist) so its styles do not change.
//
//   npm run build:css
const fs = require("fs");
const path = require("path");

const ASSETS = path.join(__dirname, "app/src/main/assets");
const baseCss = fs.readFileSync(path.join(ASSETS, "kambus.css"), "utf8");
const definedInBase = new Set();
for (const m of baseCss.matchAll(/\.((?:\\.|[A-Za-z0-9_-])+)/g)) {
  definedInBase.add(m[1].replace(/\\/g, ""));
}

module.exports = {
  content: [path.join(ASSETS, "*.html"), path.join(ASSETS, "*.js")],
  blocklist: [...definedInBase],
  // kambus.css already carries the reset and the base styles.
  corePlugins: { preflight: false },
  theme: {
    extend: {
      fontFamily: {
        sans: ['"IBM Plex Sans"', "sans-serif"],
        mono: ['"IBM Plex Mono"', "monospace"],
      },
      // Values the screens use that only newer Tailwind versions define.
      backdropBlur: { xs: "2px" },
      borderRadius: { xs: "2px" },
      zIndex: { 90: "90" },
      spacing: { 4.5: "1.125rem" },
      opacity: { 12: "0.12" },
      colors: {
        brandDark: "#3A5862",
        navy: { DEFAULT: "#173541", 900: "#0F2530" },
        ink: { DEFAULT: "#173541", muted: "#52707A" },
        brand: "#4A6F79",
        tint: "#85ADBB",
        bg: "#FAFAF8",
        surface: "#FFFFFF",
        line: "#E3E8E8",
        danger: { DEFAULT: "#B02A34", bg: "#FBE6E7", hero: "#FF8A8F" },
        warn: { DEFAULT: "#8A5F0A", bg: "#FBF1DC", hero: "#E8B04A" },
        ok: { DEFAULT: "#256B4C", bg: "#E4F2EB", hero: "#5FC79A" },
      },
    },
  },
  plugins: [],
};
