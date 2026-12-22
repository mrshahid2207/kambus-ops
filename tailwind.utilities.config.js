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

const ramp = (shades) => Object.fromEntries(
  [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950].map((step, i) => [step, shades[i]])
);
const NEUTRAL = ramp(["#FAFAF8", "#EEF2F2", "#E3E8E8", "#CBD6D9", "#7A929A", "#52707A", "#52707A", "#34525D", "#173541", "#173541", "#0F2530"]);
const BRAND = ramp(["#F1F5F6", "#E8EFF1", "#C5D6DB", "#A5C1CB", "#85ADBB", "#4A6F79", "#4A6F79", "#3A5862", "#234955", "#173541", "#0F2530"]);
const DANGER = ramp(["#FBE6E7", "#FBE6E7", "#F0C4C7", "#F0C4C7", "#D9777E", "#B02A34", "#B02A34", "#B02A34", "#8E1F28", "#8E1F28", "#5E141A"]);
const WARN = ramp(["#FBF1DC", "#FBF1DC", "#EBD9AE", "#E8B04A", "#E8B04A", "#8A5F0A", "#8A5F0A", "#8A5F0A", "#6E4B08", "#6E4B08", "#4A3205"]);
const OK = ramp(["#E4F2EB", "#E4F2EB", "#BBDDCB", "#8FD3B3", "#5FC79A", "#256B4C", "#256B4C", "#256B4C", "#1C5239", "#1C5239", "#123726"]);
const brandRamps = {
  slate: NEUTRAL, gray: NEUTRAL,
  sky: BRAND, blue: BRAND, indigo: BRAND, violet: BRAND, purple: BRAND, teal: BRAND, cyan: BRAND,
  red: DANGER, rose: DANGER,
  amber: WARN, yellow: WARN, orange: WARN,
  emerald: OK, green: OK,
};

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
      // The screens' Tailwind colour names resolve to the brand palette
      // (docs/brand), so a stray "sky" or "emerald" cannot introduce a new hue.
      colors: {
        ...brandRamps,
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
