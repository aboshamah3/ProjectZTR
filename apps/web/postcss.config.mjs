// Tailwind CSS 4 does all the work. The plugin is named as a key, not in a list: Vitest accepts only that.
const postcss = { plugins: { '@tailwindcss/postcss': {} } };

export default postcss;
