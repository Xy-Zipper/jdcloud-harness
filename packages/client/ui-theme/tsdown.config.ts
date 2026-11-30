import { clientBundle } from '../tsdown.client.ts'

export default clientBundle(
  import.meta.dirname,
  ['lib/types/index.js'],
  {
    lib: {
      copy: [{
        from: 'src/styles/{brand-font.css,montserrat-*.woff2,Montserrat-OFL.txt,conversation-theme.css,base.css,design-platform.css,focus.css,scrollbar.css,gradient-shadow-text.css,shiki.css}',
        to: 'lib/styles',
      }],
    },
  },
)
