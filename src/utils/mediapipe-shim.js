// Shim to avoid Windows build issues with @mediapipe/tasks-vision exports resolution.
// Imports from local copy of the ESM bundle to bypass case-sensitivity issues.
export { FaceLandmarker, FilesetResolver } from './vision_bundle.mjs';