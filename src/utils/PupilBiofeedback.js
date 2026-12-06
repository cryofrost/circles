/**
 * Small, dependency-free camera signal. It estimates relative pupil darkness
 * inside two eye regions supplied by the browser's FaceDetector API. The
 * signal is deliberately treated as a response hint, not a medical measure.
 */
export class PupilBiofeedback {
  #video;
  #canvas = document.createElement('canvas');
  #ctx = this.#canvas.getContext('2d', { willReadFrequently: true });
  #detector = window.FaceDetector ? new window.FaceDetector({ fastMode: true }) : null;
  #face = null;
  #lastDetection = 0;
  #stream = null;
  #samples = [];

  get available() {
    return Boolean(navigator.mediaDevices?.getUserMedia);
  }

  async start() {
    if (!window.isSecureContext) {
      throw new Error('Camera access requires HTTPS or localhost.');
    }
    if (!this.available) {
      throw new Error('This browser does not expose camera access.');
    }
    if (!this.#video) {
      this.#video = document.createElement('video');
      this.#video.autoplay = true;
      this.#video.muted = true;
      this.#video.playsInline = true;
    }
    if (!this.#stream) {
      this.#stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      this.#video.srcObject = this.#stream;
      await this.#video.play();
    }
    return true;
  }

  stop() {
    this.#stream?.getTracks().forEach(track => track.stop());
    this.#stream = null;
    this.#samples = [];
  }

  async sample(now = performance.now()) {
    if (!this.#video || this.#video.readyState < 2) return null;
    const width = this.#video.videoWidth;
    const height = this.#video.videoHeight;
    if (!width || !height) return null;
    await this.#detectFace(now, width, height);
    if (!this.#face) return null;
    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#ctx.drawImage(this.#video, 0, 0, width, height);

    const pupils = this.#pupilRegions();
    const left = this.#darkRatio(...pupils.left);
    const right = this.#darkRatio(...pupils.right);
    if (left === null || right === null) return null;
    const value = (left + right) / 2;
    this.#samples.push(value);
    if (this.#samples.length > 30) this.#samples.shift();
    return value;
  }

  /**
   * Capture and annotate a single camera frame for debugging the pupil signal.
   * The returned canvas is independent from the hidden sampling canvas.
   */
  async captureFeedback(targetCanvas) {
    await this.start();
    const width = this.#video.videoWidth;
    const height = this.#video.videoHeight;
    if (!width || !height) throw new Error('Camera has not produced a frame yet.');

    await this.#detectFace(performance.now(), width, height);
    if (!this.#face) throw new Error('No face detected in the camera frame.');

    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#ctx.drawImage(this.#video, 0, 0, width, height);
    targetCanvas.width = width;
    targetCanvas.height = height;
    const ctx = targetCanvas.getContext('2d');
    ctx.drawImage(this.#video, 0, 0, width, height);

    const pupils = this.#pupilRegions();
    const detected = Object.entries(pupils).map(([side, region]) => {
      const bounds = this.#darkBounds(...region);
      const result = { side, bounds, size: bounds ? { width: bounds.width, height: bounds.height } : null };
      const [x, y, regionWidth, regionHeight] = region;
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = Math.max(2, width / 320);
      ctx.strokeRect(x, y, regionWidth, regionHeight);
      if (bounds) {
        ctx.strokeStyle = '#ff3b30';
        ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
      }
      return result;
    });

    console.table(detected.map(({ side, size }) => ({
      pupil: side,
      width: size?.width ?? 0,
      height: size?.height ?? 0,
    })));
    return detected;
  }

  async #detectFace(now, width, height) {
    if (now - this.#lastDetection > 250 && this.#detector) {
      const faces = await this.#detector.detect(this.#video);
      this.#face = faces[0]?.boundingBox || null;
      this.#lastDetection = now;
    }
    if (!this.#detector) {
      this.#face = { x: width * 0.15, y: height * 0.12, width: width * 0.7, height: height * 0.76 };
    }
  }

  #pupilRegions() {
    const face = this.#face;
    const eyeY = face.y + face.height * 0.36;
    return {
      left: [face.x + face.width * 0.18, eyeY, face.width * 0.25, face.height * 0.16],
      right: [face.x + face.width * 0.57, eyeY, face.width * 0.25, face.height * 0.16],
    };
  }

  #darkBounds(x, y, width, height) {
    const sx = Math.max(0, Math.floor(x));
    const sy = Math.max(0, Math.floor(y));
    const sw = Math.min(this.#canvas.width - sx, Math.max(1, Math.floor(width)));
    const sh = Math.min(this.#canvas.height - sy, Math.max(1, Math.floor(height)));
    if (sw < 2 || sh < 2) return null;
    const pixels = this.#ctx.getImageData(sx, sy, sw, sh).data;
    let minX = sw;
    let minY = sh;
    let maxX = -1;
    let maxY = -1;
    for (let row = 0; row < sh; row += 1) {
      for (let column = 0; column < sw; column += 1) {
        const index = (row * sw + column) * 4;
        const luminance = pixels[index] * 0.299 + pixels[index + 1] * 0.587 + pixels[index + 2] * 0.114;
        if (luminance >= 55) continue;
        minX = Math.min(minX, column);
        minY = Math.min(minY, row);
        maxX = Math.max(maxX, column);
        maxY = Math.max(maxY, row);
      }
    }
    return maxX < 0 ? null : { x: sx + minX, y: sy + minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }

  #darkRatio(x, y, width, height) {
    const sx = Math.max(0, Math.floor(x));
    const sy = Math.max(0, Math.floor(y));
    const sw = Math.min(this.#canvas.width - sx, Math.max(1, Math.floor(width)));
    const sh = Math.min(this.#canvas.height - sy, Math.max(1, Math.floor(height)));
    if (sw < 2 || sh < 2) return null;
    const pixels = this.#ctx.getImageData(sx, sy, sw, sh).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const luminance = pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114;
      if (luminance < 55) dark += 1;
    }
    return dark / (pixels.length / 4);
  }
}
