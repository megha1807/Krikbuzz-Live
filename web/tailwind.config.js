/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        cricket: {
          950: "#06251b",
          900: "#0b3d2e",
          800: "#11513e",
          700: "#176951",
          100: "#d6ece3",
          50: "#eef6f2",
        },
        canvas: "#f3f6f4",
      },
    },
  },
  plugins: [],
};
