import { FaceLandmarker, FilesetResolver } from './mediapipe-shim.js';

/**
 * Camera signal based on MediaPipe facial landmarks. It estimates relative
 * pupil darkness inside localized eye regions. The signal is deliberately
 * treated as a response hint, not a medical measure.
 */
export class PupilBiofeedback {
  #video;
  #canvas = document.createElement('canvas');
  #ctx = this.#canvas.getContext('2d', { willReadFrequently: true });
  #detector = window.FaceDetector ? new window.FaceDetector({ fastMode: true }) : null;
  #landmarker = null;
  #landmarkerPromise = null;
  #landmarks = null;
  #lastLandmarkTime = 0;
  #face = null;
  #lastDetection = 0;
  #stream = null;
  #samples = [];
  #pupilSizes = null;
  #enabled = false;

  get enabled() {
    return this.#enabled;
  }

  setEnabled(enabled) {
    this.#enabled = Boolean(enabled);
    if (!this.#enabled) this.stop();
  }

  get available() {
    return Boolean(navigator.mediaDevices?.getUserMedia);
  }

  get pupilSizes() {
    return this.#pupilSizes;
  }

  async start() {
    if (!this.#enabled) return false;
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
    this.#pupilSizes = null;
  }

  async sample(now = performance.now()) {
    if (!this.#enabled) return null;
    if (!this.#video || this.#video.readyState < 2) return null;
    const width = this.#video.videoWidth;
    const height = this.#video.videoHeight;
    if (!width || !height) return null;
    await this.#detectFace(now, width, height);
    if (!this.#face) {
      this.#pupilSizes = null;
      return null;
    }
    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#ctx.drawImage(this.#video, 0, 0, width, height);

    const pupils = this.#pupilRegions();
    this.#pupilSizes = Object.entries(pupils).map(([side, region]) => {
      const bounds = this.#darkBounds(...region);
      return { side, size: bounds ? { width: bounds.width, height: bounds.height } : null };
    });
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
    if (!this.#enabled) throw new Error('Enable pupil sizes feedback first.');
    await this.start();
    const width = this.#video.videoWidth;
    const height = this.#video.videoHeight;
    if (!width || !height) throw new Error('Camera has not produced a frame yet.');

    await this.#detectFace(performance.now(), width, height);
    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#ctx.drawImage(this.#video, 0, 0, width, height);
    targetCanvas.width = width;
    targetCanvas.height = height;
    const ctx = targetCanvas.getContext('2d');
    ctx.drawImage(this.#video, 0, 0, width, height);
    if (!this.#face) return null;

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
    this.#pupilSizes = detected.map(({ side, size }) => ({ side, size }));

    return detected;
  }

  async #detectFace(now, width, height) {
    if (await this.#detectLandmarks(now)) return;
    if (now - this.#lastDetection > 250 && this.#detector) {
      const faces = await this.#detector.detect(this.#video);
      this.#face = faces[0]?.boundingBox || null;
      this.#lastDetection = now;
    }
    if (!this.#detector) {
      this.#face = { x: width * 0.15, y: height * 0.12, width: width * 0.7, height: height * 0.76 };
    }
  }

  async #detectLandmarks(now) {
    if (!this.#landmarkerPromise) {
      this.#landmarkerPromise = this.#createLandmarker();
    }
    try {
      const landmarker = await this.#landmarkerPromise;
      if (!landmarker) return false;
      this.#landmarker = landmarker;
      const timestamp = Math.max(this.#lastLandmarkTime + 1, Math.round(now));
      this.#lastLandmarkTime = timestamp;
      const result = this.#landmarker.detectForVideo(this.#video, timestamp);
      this.#landmarks = result.faceLandmarks?.[0] || null;
      if (!this.#landmarks) {
        this.#face = null;
        return true;
      }
      this.#face = this.#landmarkBounds(this.#landmarks);
      return true;
    } catch (error) {
      console.warn('MediaPipe face landmarks unavailable; using face detector fallback.', error);
      this.#landmarkerPromise = Promise.resolve(null);
      this.#landmarker = null;
      this.#landmarks = null;
      return false;
    }
  }

  async #createLandmarker() {
    const vision = await FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm'
    );
    return FaceLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
      numFaces: 1,
    });
  }

  #landmarkBounds(landmarks) {
    const xs = landmarks.map(point => point.x * this.#video.videoWidth);
    const ys = landmarks.map(point => point.y * this.#video.videoHeight);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }

  #pupilRegions() {
    if (this.#landmarks) {
      // MediaPipe Face Landmarker iris landmarks: 468–472 (viewer-left)
      // and 473–477 (viewer-right). The surrounding eyelid landmarks keep
      // the darkness scan tight without assuming a face-box percentage.
      return {
        left: this.#landmarkRegion([33, 133, 160, 159, 158, 157, 173], 0.12),
        right: this.#landmarkRegion([362, 263, 387, 386, 385, 384, 398], 0.12),
      };
    }
    const face = this.#face;
    const eyeY = face.y + face.height * 0.36;
    return {
      left: [face.x + face.width * 0.18, eyeY, face.width * 0.25, face.height * 0.16],
      right: [face.x + face.width * 0.57, eyeY, face.width * 0.25, face.height * 0.16],
    };
  }

  #landmarkRegion(indices, paddingRatio) {
    const points = indices.map(index => this.#landmarks[index]);
    const xs = points.map(point => point.x * this.#canvas.width);
    const ys = points.map(point => point.y * this.#canvas.height);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const width = Math.max(...xs) - x;
    const height = Math.max(...ys) - y;
    const paddingX = width * paddingRatio;
    const paddingY = height * paddingRatio;
    return [x - paddingX, y - paddingY, width + paddingX * 2, height + paddingY * 2];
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
