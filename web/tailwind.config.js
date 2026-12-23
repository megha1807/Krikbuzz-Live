/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        pitch: {
          950: "#071310",
          900: "#0c1f1a",
          800: "#122c25",
          700: "#193c32",
        },
        signal: {
          green: "#22c55e",
          amber: "#f59e0b",
          red: "#ef4444",
          sky: "#38bdf8",
        },
      },
    },
  },
  plugins: [],
};
