# dropconvert

[한국어](./README.ko.md) | [日本語](./README.ja.md)

Convert a local video to an animated GIF or WebP without uploading it.
dropconvert runs entirely in the browser and bundles all runtime code with the
application.

[Open dropconvert](https://wasm-motion-converter.pages.dev/)

## How to use it

1. Select a video from your device. The file stays in your browser.
2. Choose GIF or WebP, a quality preset, an output scale, and how many times the
   animation plays (forever by default). If the browser can
   read the video's duration, you can also select a shorter clip.
3. Start the conversion, then preview and download the result. Progress and
   cancellation controls remain available while conversion is running.

Use the frame buttons or enter a time such as `0:04.266667` to refine the cut.
Repeat the selection or preview the join. **Find loop** looks for up to three
returns to the starting pose. Select a candidate to preview it, then apply it
to change only the end. In **Performance**, Auto follows quality. Choose a
manual frame rate to keep it independent of quality. WebP can follow the
source up to 60 fps. **Suggest FPS** samples motion on demand. Apply a
suggestion to change only the target rate. Skipped or identical frames can
reduce the saved count. Neither tool uploads the video.

For a large video, select just the clip you need. Supported local MP4
(including fragmented MP4), WebM and MKV files can be up to 16 GiB. The
usual limit for other inputs is 500 MiB. Opening a file can take time while
the app checks block or fragment headers to build an index. Decoding may
start at a keyframe before the clip. A short selection still needs to fit the
index, frame and output limits.

## Browser requirements

The supported browsers are the latest stable Chrome, Edge, Firefox, and Safari
within their available desktop and mobile platform scope. The interface uses
native modal dialogs, CSS anchor positioning, and pointer capture; earlier
browser releases are outside the support range.

dropconvert requires WebCodecs (`VideoDecoder` and `VideoFrame`) and
WebAssembly. GIF encoding and the software VP8 encoder require standard 128-bit
WebAssembly SIMD. Input codec support varies by browser and operating system; the app
checks the selected file and reports unsupported configurations.

Cross-Origin-Opener-Policy (COOP) and Cross-Origin-Embedder-Policy (COEP)
headers remain enabled as a security boundary and make `SharedArrayBuffer`
available. The current single-threaded WASM encoders do not require
`SharedArrayBuffer` or cross-origin isolation.

Video conversion can use substantial CPU and memory. Shorter clips, lower
quality, and a smaller output scale reduce the workload.

## Privacy

Conversion, preview, and output generation happen locally in the browser. The
application does not upload media for server-side processing and does not load
runtime code from a CDN.

## Development

One maintainer develops this project with AI assistance. External pull requests
and patches are not accepted.

See the [development guide](./CONTRIBUTING.md) for setup and validation and
the [testing guide](./test/README.md) for test profiles and fixtures.

## Support

- Usage questions and troubleshooting: [Support](./SUPPORT.md)
- Bugs and feature requests: [GitHub Issues](https://github.com/PiesP/wasm-motion-converter/issues)
- Vulnerabilities and privacy concerns: [Security policy](./.github/SECURITY.md)

## License

Project code is distributed under the [MIT license](./LICENSE). The distributed
WASM modules include material with additional terms. See the
[license and source notices](./public/LICENSES.md) and the
[GIF quantizer provenance review](https://github.com/PiesP/wasm-motion-converter/issues/532).
