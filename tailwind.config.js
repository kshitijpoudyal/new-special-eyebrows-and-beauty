// Tailwind settings for index.html, admin.html, kiosk.html and shop.html.
// After changing classes in the HTML/JS, rebuild css/tailwind.css with:
//   npm install && npm run build:css
/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './admin.html', './kiosk.html', './shop.html', './js/**/*.js'],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        "error":"#ba1a1a","on-tertiary-fixed-variant":"#653759","secondary":"#775a19",
        "primary-container":"#c9446d","surface-variant":"#e5e2e0","on-tertiary":"#ffffff",
        "primary-fixed-dim":"#ffb1c2","surface":"#fcf9f7","on-primary-container":"#fffbff",
        "surface-container":"#f0edeb","surface-bright":"#fcf9f7","inverse-on-surface":"#f3f0ee",
        "on-primary":"#ffffff","on-secondary-fixed":"#261900","on-error-container":"#93000a",
        "inverse-surface":"#30302f","primary":"#a82a55","surface-container-low":"#f6f3f1",
        "outline-variant":"#ddbfc4","on-secondary-container":"#785a1a","on-background":"#1b1c1b",
        "on-tertiary-container":"#fffbff","background":"#fcf9f7","tertiary-fixed-dim":"#f1b4dd",
        "on-surface":"#1b1c1b","primary-fixed":"#ffd9df","on-secondary-fixed-variant":"#5d4201",
        "surface-container-high":"#eae8e6","outline":"#8a7175","surface-dim":"#dcd9d8",
        "on-error":"#ffffff","surface-container-lowest":"#ffffff","inverse-primary":"#ffb1c2",
        "on-primary-fixed-variant":"#8b1040","tertiary-container":"#986488","on-secondary":"#ffffff",
        "tertiary":"#7d4c6f","on-surface-variant":"#574145","error-container":"#ffdad6",
        "secondary-fixed-dim":"#e9c176","surface-tint":"#ab2d57","secondary-container":"#fed488",
        "on-primary-fixed":"#3f0018","on-tertiary-fixed":"#330b2b","tertiary-fixed":"#ffd7ef",
        "surface-container-highest":"#e5e2e0","secondary-fixed":"#ffdea5"
      },
      borderRadius: { "DEFAULT":"0.25rem","lg":"0.5rem","xl":"0.75rem","full":"9999px" },
      fontFamily: { "headline":["Noto Serif"],"body":["Manrope"],"label":["Manrope"] }
    }
  },
  plugins: [require('@tailwindcss/forms'), require('@tailwindcss/container-queries')],
};
