// Builds the sidebar into single self-contained HTML files (MCP App resources
// must be one document): inlines the bundled JS and the CSS.
//   dist/sidebar.html  picks its adapter: MCP host → mcp-app, window.__WAFFLES__ → local, else demo
//   dist/dev.html      always the demo adapter (shared/sim.js in the page)
import { mkdir } from 'node:fs/promises'

const dir = import.meta.dir
const out = await Bun.build({
  entrypoints: [`${dir}/src/main.js`],
  target: 'browser',
  format: 'esm',
  minify: true,
  splitting: false,
})
if (!out.success) {
  for (const l of out.logs) console.error(l)
  process.exit(1)
}
const js = (await out.outputs[0].text()).replace(/<\/script/gi, '<\\/script')
// The display serif (Letter White): Georgia where the system has it (Mac,
// Windows, iPhone); elsewhere (Android, Linux) a bundled open serif, Source
// Serif 4 (SIL OFL, src/fonts/OFL.txt), inlined as data: URIs because the
// hosts' CSP blocks font fetches. Files are unmodified.
const font = async (f: string) => `url(data:font/woff2;base64,${Buffer.from(await Bun.file(`${dir}/src/fonts/${f}`).arrayBuffer()).toString('base64')}) format("woff2")`
const fonts = `@font-face{font-family:"Waffles Serif";font-style:normal;font-weight:400;font-display:swap;src:${await font('serif-regular.woff2')}}
@font-face{font-family:"Waffles Serif";font-style:italic;font-weight:400;font-display:swap;src:${await font('serif-italic.woff2')}}
`
const css = fonts + (await Bun.file(`${dir}/src/style.css`).text())
const tpl = await Bun.file(`${dir}/src/index.html`).text()
const page = (head = '') =>
  tpl
    .replace('<!--WAFFLES_HEAD-->', head)
    .replace('/*WAFFLES_CSS*/', () => css)
    .replace('/*WAFFLES_JS*/', () => js)

await mkdir(`${dir}/dist`, { recursive: true })
await Bun.write(`${dir}/dist/sidebar.html`, page())
await Bun.write(`${dir}/dist/dev.html`, page('<script>window.__WAFFLES_ADAPTER__="demo"</script>'))
const kb = (s: string) => `${(new TextEncoder().encode(s).length / 1024).toFixed(0)} KB`
console.log(`dist/sidebar.html ${kb(page())}  dist/dev.html ${kb(page('x'))}`)
