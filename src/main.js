import 'bootstrap/dist/js/bootstrap.bundle.min.js';
import { LayerStore } from './state/LayerStore.js';
import { GLMantrasRenderer } from './renderers/GLMantrasRenderer.js';
import { renderCircles, renderLines, renderMantras } from './renderers/canvas2d.js';
import { LayerPanel } from './ui/LayerPanel.js';
import { GlobalControls } from './ui/GlobalControls.js';
import { GamepadController } from './controller/GamepadController.js';
import { ProtocolSequencer } from './state/ProtocolSequencer.js';
import { ProtocolJournal } from './state/ProtocolJournal.js';
import { PupilBiofeedback } from './utils/PupilBiofeedback.js';
import { updateBreathe, createBreatheState } from './utils/breathe.js';

class App {
  #store = new LayerStore();
  #glRenderer;
  #ctx;
  #bgCtx;
  #protocol;
  #journal = new ProtocolJournal();
  #biofeedback = new PupilBiofeedback();
  #breatheStates = new Map();
  #feedbackCanvas;
  #feedbackActive = false;
  #feedbackFrameId = null;
  #feedbackAnimationCanvases;
  #showPupilSizes = false;
  #fpsFrameCount = 0;
  #fpsWindowStart;

  init() {
    // ── canvases ───────────────────────────────────────────────────────
    const bgCanvas = document.getElementById('backgroundCanvas');
    const fgCanvas = document.getElementById('foregroundCanvas');
    const glCanvas = document.getElementById('webglCanvas');
    this.#feedbackCanvas = document.getElementById('feedbackCanvas');

    bgCanvas.width = window.innerWidth;
    bgCanvas.height = window.innerHeight;
    fgCanvas.width = window.innerWidth;
    fgCanvas.height = window.innerHeight;

    this.#bgCtx = bgCanvas.getContext('2d');
    this.#ctx = fgCanvas.getContext('2d');
    this.#glRenderer = new GLMantrasRenderer(glCanvas);

    this.#protocol = new ProtocolSequencer({
      applyFrequency: frequency => this.#store.setSpeedsFromFrequency(frequency),
      biofeedback: this.#biofeedback,
      journal: this.#journal,
    });

    // ── UI ─────────────────────────────────────────────────────────────
    const layerPanel = new LayerPanel(this.#store, document.getElementById('layers'));
    new GlobalControls(this.#store, this.#protocol, this.#journal);
    new GamepadController(
      this.#store,
      layerPanel,
      document.getElementById('controllerStatus')
    ).start();

    document.getElementById('feedbackButton').addEventListener('click', () => {
      if (this.#feedbackActive) this.#stopFeedback();
      else this.#showFeedback([bgCanvas, fgCanvas, glCanvas]);
    });
    const pupilSizesCheckbox = document.getElementById('pupilSizesCheckbox');
    const feedbackButton = document.getElementById('feedbackButton');
    this.#biofeedback.setEnabled(false);
    pupilSizesCheckbox.addEventListener('change', event => {
      this.#showPupilSizes = event.target.checked;
      this.#biofeedback.setEnabled(this.#showPupilSizes);
      feedbackButton.disabled = !this.#showPupilSizes;
      if (!this.#showPupilSizes) {
        if (this.#feedbackActive) this.#stopFeedback();
        delete document.getElementById('stageOverlay').dataset.pupilStatus;
      } else if (this.#protocol.running) {
        this.#biofeedback.start().catch(error => {
          document.getElementById('controllerStatus').textContent = error.message;
        });
      }
    });

    // ── load default layout ────────────────────────────────────────────
    fetch('/default_layout.json')
      .then(r => {
        if (!r.ok) throw new Error(r.statusText);
        return r.json();
      })
      .then(data => {
        this.#store.setLayers(data);
        this.#store.setAllBreathe(true);
        console.info('Default layout loaded');
      })
      .catch(err => console.error('Failed to load default layout:', err));

    // ── animation loop ─────────────────────────────────────────────────
    requestAnimationFrame(this.#loop);
  }

  async #showFeedback(animationCanvases) {
    const button = document.getElementById('feedbackButton');
    this.#feedbackAnimationCanvases = animationCanvases;
    this.#feedbackActive = true;
    this.#protocol.pause();
    this.#feedbackCanvas.hidden = true;
    animationCanvases.forEach(canvas => { canvas.hidden = true; });
    try {
      const detected = await this.#biofeedback.captureFeedback(this.#feedbackCanvas);
      if (!this.#feedbackActive) return;
      this.#feedbackCanvas.hidden = false;
      button.textContent = 'Stop feedback';
      document.getElementById('controllerStatus').textContent =
        'Live feedback. Cyan: eye region; red: detected pupil.';
      this.#updatePupilStatus(detected);
      this.#feedbackFrameId = requestAnimationFrame(this.#feedbackLoop);
    } catch (error) {
      this.#stopFeedback();
      document.getElementById('controllerStatus').textContent = error.message;
      console.error('Failed to capture pupil feedback:', error);
    }
  }

  #feedbackLoop = async () => {
    if (!this.#feedbackActive) return;
    try {
      const detected = await this.#biofeedback.captureFeedback(this.#feedbackCanvas);
      this.#updatePupilStatus(detected);
      this.#feedbackFrameId = requestAnimationFrame(this.#feedbackLoop);
    } catch (error) {
      this.#stopFeedback();
      document.getElementById('controllerStatus').textContent = error.message;
      console.error('Failed to update pupil feedback:', error);
    }
  };

  #updatePupilStatus(detected) {
    if (!this.#showPupilSizes) {
      delete document.getElementById('stageOverlay').dataset.pupilStatus;
      return;
    }
    if (!detected) {
      document.getElementById('stageOverlay').dataset.pupilStatus = 'Pupils: waiting for face';
      return;
    }
    const sizes = detected.map(({ side, size }) =>
      `${side}: ${size ? `${size.width} × ${size.height} px` : 'not detected'}`
    );
    document.getElementById('stageOverlay').dataset.pupilStatus =
      `Pupils: ${sizes.join(' · ')}`;
  }

  #stopFeedback() {
    this.#feedbackActive = false;
    if (this.#feedbackFrameId !== null) cancelAnimationFrame(this.#feedbackFrameId);
    this.#feedbackFrameId = null;
    this.#biofeedback.stop();
    this.#feedbackCanvas.hidden = true;
    this.#feedbackAnimationCanvases?.forEach(canvas => { canvas.hidden = false; });
    document.getElementById('feedbackButton').textContent = 'Feedback';
    document.getElementById('controllerStatus').textContent = 'Live feedback stopped.';
    delete document.getElementById('stageOverlay').dataset.pupilStatus;
  }

  #loop = () => {
    const time = performance.now();
    this.#updateFps(time);
    const ctx = this.#ctx;
    const bgCtx = this.#bgCtx;
    this.#protocol.tick(time);
    if (this.#protocol.running && !this.#feedbackActive) {
      this.#updatePupilStatus(this.#biofeedback.pupilSizes);
    } else if (!this.#feedbackActive) {
      delete document.getElementById('stageOverlay').dataset.pupilStatus;
    }
    const modulation = this.#protocol.running ? this.#protocol.modulation(time) : 1;

    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    bgCtx.clearRect(0, 0, bgCtx.canvas.width, bgCtx.canvas.height);

    this.#glRenderer.beginFrame();

    this.#store.forEachLayer(layer => {
      const animation = this.#animationFor(layer, time);
      ctx.save();
      ctx.globalAlpha = layer.opacity * modulation;

      switch (layer.type) {
        case 'circles':
          renderCircles(ctx, bgCtx, layer, time, animation);
          break;
        case 'lines':
          renderLines(ctx, layer, time, animation);
          break;
        case 'mantras':
          renderMantras(ctx, layer, time, animation);
          break;
        case 'mantrasGL':
          this.#glRenderer.renderLayer(layer, time, modulation, animation);
          break;
      }

      ctx.restore();
    });

    requestAnimationFrame(this.#loop);
  };

  #updateFps(time) {
    this.#fpsFrameCount += 1;
    if (this.#fpsWindowStart === undefined) {
      this.#fpsWindowStart = time;
      return;
    }

    const elapsed = time - this.#fpsWindowStart;
    if (elapsed < 1000) return;

    const fps = Math.round(this.#fpsFrameCount * 1000 / elapsed);
    document.getElementById('stageOverlay').dataset.fpsStatus = `FPS: ${fps}`;
    this.#fpsFrameCount = 0;
    this.#fpsWindowStart = time;
  }

  #animationFor(layer, time) {
    if (!layer.breathe) {
      this.#breatheStates.delete(layer.id);
      return {
        speed: layer.speed,
        spin: layer.spin,
        phase: layer.spin * time * 0.001 * layer.speed,
      };
    }

    if (!this.#breatheStates.has(layer.id)) {
      this.#breatheStates.set(layer.id, createBreatheState(layer.spin, time));
    }
    const state = this.#breatheStates.get(layer.id);
    const result = updateBreathe(state, layer.speed, time);
    this.#breatheStates.set(layer.id, result.nextState);

    // Breathe timing is shared by every layer, but only the WebGL mantra
    // layer uses the alternating direction. Other layers keep their own
    // configured direction and continue rotating continuously.
    if (layer.type !== 'mantrasGL') {
      return {
        speed: layer.speed,
        spin: layer.spin,
        phase: layer.spin * time * 0.001 * layer.speed,
      };
    }

    return { speed: result.speed, spin: result.spin, phase: result.phase };
  };
}

document.addEventListener('DOMContentLoaded', () => new App().init());
