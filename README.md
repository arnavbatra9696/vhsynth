# VHSynth

**[▶ Open the live shader](https://vhsynth.vercel.app)** · [How it works](https://vhsynth.vercel.app/#how) · [Source in the browser](https://vhsynth.vercel.app/#code) · by [Arnav Batra](https://arnavbatra.in)

[![VHSynth: black liquid chrome with orange and blue highlights, glow and film grain](site/og.jpg)](https://vhsynth.vercel.app)

A real-time WebGPU shader. Black liquid chrome drifts slowly across the screen, bright edges bloom, and the whole frame is graded like an 80s VHS tape. Move the cursor and a smoky blob follows it, turning the picture under it into pixels and text characters.

It runs in any browser with WebGPU: recent Chrome or Edge, Safari 18+, or Firefox with WebGPU turned on. Browsers without it get a still frame and the explainer.

## What's on the page

- **Shader.** The live canvas. The tweak menu (top right) has sliders for bloom, threshold, spread, hue, saturation and blob shift, a WGSL editor you can type into while it runs, and a PNG export. `H` hides all the UI. `M` plays background music ("Rave Out" by Turno, Skepsis and Charlotte Plank), which stays off until you ask for it.
- **[How it works](https://vhsynth.vercel.app/#how).** A pan-and-zoom whiteboard that walks through the pipeline in plain English. Every box shows the real code for that step.
- **[Code](https://vhsynth.vercel.app/#code).** The shader source the GPU receives, comments stripped.

## How it's built

Three render passes, no libraries:

1. **Scene** ([`site/shader.js`](site/shader.js), Part A). A fragment shader builds a height field of round fibres warped by fractal noise, then shades it as chrome reflecting a dark studio with a few narrow light strips. Sampling the reflection at 7 wavelengths gives the orange and blue fringes. The cursor blob is drawn here too. Everything goes into a 16-bit float (HDR) texture, so highlights can go brighter than white.
2. **Bloom.** The bright parts are pulled out with a soft threshold, shrunk through six mip levels with a 13-tap filter, then added back up with a tent filter. This is the same approach most game engines use.
3. **Finish.** Tonemapping, the 80s colour grade, hue and saturation, film grain, scanlines and a Bayer dither to hide banding.

The cursor leaves an 8-point trail that the shader reads as a uniform array. That trail gives the blob its tail and the blur its wake.

The default look lives in two places in `site/shader.js`: `DEFAULTS` for the slider values and the constants at the top of the scene shader (`FREQ`, `SPEED`, `BEND`, `BLOB_TINT` and friends) for the shape and motion.

## Run it locally

It's plain HTML, CSS and JS with no build step.

```sh
node server.js
# open http://localhost:4173
```

`server.js` only serves the `site/` folder and has no dependencies. Any other static server pointed at `site/` works too.

## Project layout

```
site/            the website (this folder is what gets deployed)
  index.html     markup, styles, tabs, whiteboard, music
  shader.js      WGSL sources, the WebGPU renderer, the UI loop
  cursor.js      the custom cursor
  img/           stills for the How it works board
  llms.txt       a plain-text summary of the project for LLMs and crawlers
tools/           headless renders with Dawn (WebGPU for Node) + sharp
server.js        tiny static server for local testing
```

`tools/` renders the stage images, the share image and the animated logo straight from `site/shader.js`, so the pictures on the site always match the real shader. Run `npm install` there, then `npm run stages`, `npm run og` or `npm run logo`.

## Deploy

Hosted on Vercel as a static site. From `site/`:

```sh
vercel deploy --prod
```

`site/vercel.json` sets cache headers for images and scripts.

---

Made by [Arnav Batra](https://arnavbatra.in). Music via YouTube, all rights with the artists.
