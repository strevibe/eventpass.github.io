# QR Scanner runtime

This directory contains `qr-scanner` by Nimiq, vendored from the official repository: https://github.com/nimiq/qr-scanner . The library and its included worker are distributed under the MIT License in `LICENSE`.

Both files are served locally so the camera reader continues to work without a network connection after EVENTPASS Local is started. The library uses the native `BarcodeDetector` when available and its bundled decoder worker as a fallback.
