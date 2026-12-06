// Shim to avoid Windows build issues with @mediapipe/tasks-vision exports resolution.
// Re-exports the needed symbols from the package.
export { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';