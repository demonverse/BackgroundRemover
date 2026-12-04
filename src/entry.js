// Re-exports the one function the page needs, so esbuild can bundle the
// library and its dependencies into vendor/bgremoval.js.
export { removeBackground } from '@imgly/background-removal';
