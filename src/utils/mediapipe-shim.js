// Shim to avoid Windows build issues with @mediapipe/tasks-vision exports resolution.
// Imports from package root - resolve.mainFields prioritizes 'browser' field (vision_bundle.mjs).
export { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';