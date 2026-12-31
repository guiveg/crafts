// Web de la documentación (dic-26): VitePress sobre las páginas de docs/, que se siguen leyendo igual en GitHub.
// npm run dev (en docs/) la sirve en local; la acción .github/workflows/docs.yml la publica en GitHub Pages
import { defineConfig } from 'vitepress'

const REPO = 'https://github.com/guiveg/crafts'

export default defineConfig({
  title: 'CRAFTS',
  description: 'Configurable REST APIs over Files, Triplestores and Services',
  lang: 'en',
  // GitHub Pages de un proyecto: https://guiveg.github.io/crafts/
  base: '/crafts/',
  cleanUrls: true,
  // el README.md de cada carpeta es su portada, como en GitHub
  rewrites: {
    'README.md': 'index.md',
    'how-to/README.md': 'how-to/index.md'
  },
  srcExclude: [ '**/node_modules/**' ],
  markdown: {
    // los ids de los títulos como los de GitHub ("5. Monitor it" → 5-monitor-it), para que los enlaces de las
    // páginas valgan en los dos sitios (VitePress pondría "_5-monitor-it")
    anchor: {
      slugify: text => text.trim().toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')
    },
    // las páginas hablan de plantillas Mustache ({{iri}}): que Vue no las tome por interpolaciones
    config(md) {
      const inline = md.renderer.rules.code_inline
      md.renderer.rules.code_inline = (tokens, idx, options, env, self) =>
        inline(tokens, idx, options, env, self).replace(/^<code/, '<code v-pre')
      const text = md.renderer.rules.text
      md.renderer.rules.text = (tokens, idx, options, env, self) =>
        text(tokens, idx, options, env, self).replaceAll('{{', '&#123;&#123;').replaceAll('}}', '&#125;&#125;')
    }
  },
  themeConfig: {
    nav: [
      { text: 'Tutorial', link: '/tutorials/first-api' },
      { text: 'How-to guides', link: '/how-to/' },
      { text: 'Reference', link: '/reference/configuration' },
      { text: 'Explanation', link: '/explanation/architecture' }
    ],
    sidebar: [
      { text: 'Tutorial', items: [ { text: 'Your first API', link: '/tutorials/first-api' } ] },
      { text: 'Read data', items: [
        { text: 'From a SPARQL endpoint', link: '/how-to/read-sparql' },
        { text: 'Files and SQL templates', link: '/how-to/files-sql' },
        { text: 'Third-party REST APIs', link: '/how-to/rest-sources' },
        { text: 'Compose APIs', link: '/how-to/compose' },
        { text: 'Secrets', link: '/how-to/secrets' }
      ] },
      { text: 'Write data', items: [
        { text: 'In files', link: '/how-to/write-files' },
        { text: 'In a SPARQL store', link: '/how-to/write-sparql' },
        { text: 'Users of apps', link: '/how-to/user-writes' }
      ] },
      { text: 'Serve and run', items: [
        { text: 'JSON-LD, Turtle, N-Triples', link: '/how-to/jsonld' },
        { text: 'Provenance', link: '/how-to/provenance' },
        { text: 'Validate before publishing', link: '/how-to/validate' },
        { text: 'Previous versions', link: '/how-to/versions' },
        { text: 'Deploy', link: '/how-to/deploy' },
        { text: 'Migrate from version 2', link: '/how-to/migrate-v2' }
      ] },
      { text: 'Reference', items: [ { text: 'Configuration', link: '/reference/configuration' } ] },
      { text: 'Explanation', items: [
        { text: 'How CRAFTS works', link: '/explanation/architecture' },
        { text: 'Security model', link: '/explanation/security' },
        { text: 'How writes work', link: '/explanation/writes' }
      ] }
    ],
    search: { provider: 'local' },
    outline: [ 2, 3 ],
    editLink: { pattern: `${REPO}/edit/v3/docs/:path`, text: 'Edit this page on GitHub' },
    socialLinks: [ { icon: 'github', link: REPO } ],
    footer: { message: 'CRAFTS 3 · Apache License 2.0', copyright: 'GSIC/EMIC, Universidad de Valladolid' }
  }
})
