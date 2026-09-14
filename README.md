# URDFlex --- A web-based URDF viewer and editor

URDFlex is web-based URDF viewer and editor that allows you to visually check your URDF models. You can load your URDF model or start from the scratch.

## Usage

Just double click the `urdflex.html` and URDFlex will run in your browser.

![](demo.png)

## License

MIT
## Editing

Edits update the preview after a short pause. Invalid XML or joint graphs show an
error while keeping the last valid model visible. Display settings and joint poses
survive edits; use **Fit view** to reframe the camera. Continuous-joint sliders use
−π to π radians. Mesh files are currently displayed as skeleton placeholders.
The standalone page requires internet access for its CDN dependencies.

## Development

Edit `urdflex.jsx`, then regenerate the standalone page:

```sh
python3 scripts/build-html.py
```

Browser regression checks require Python and Playwright with Chromium installed:

```sh
python3 -m pip install playwright
python3 -m playwright install chromium
python3 tests/browser_regression.py
```

Set `CHROMIUM_EXECUTABLE` to use an existing Chromium installation. The suite checks
model validation, transforms, editing state, controls, export, and responsive layout.
