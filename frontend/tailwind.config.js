/** Tailwind build for the portal. Replaces the Tailwind Play CDN, which is not meant for production. */
module.exports = {
  content: ['./public/index.html', './public/app.js', './public/screening.js'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['Comfortaa', 'cursive', 'sans-serif'],
      },
      colors: {
        cream: '#fcf9f2',
        teal: { deep: '#bd4488', dark: '#9e3570', soft: 'rgba(120, 110, 163, 0.08)' },
        brand: { DEFAULT: '#786ea3', dark: '#5f527a', light: '#aa73cb' },
        pinkhead: '#f7c7db',
        softblue: '#d6e6ee',
        sage: '#d9e5da',
        charcoal: '#4a3b32',
        bodytxt: '#6b5a4e',
        muted: '#a39183',
        alert: { red: '#B9382C', bg: '#FDF1F0', border: '#E8BEB9' },
      },
    },
  },
  plugins: [],
};
