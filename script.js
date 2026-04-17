/* ─────────────────────────────────────────────
   AirDraw — script.js
   Hand-tracking AR drawing app
───────────────────────────────────────────── */
"use strict";

// ── CONFIG ─────────────────────────────────────
const CFG = {
  modelType:       "lite",          // 'lite' (fast) or 'full' (accurate)
  maxHands:        1,
  detectionConf:   0.75,
  trackingConf:    0.65,
  smoothingAlpha:  0.3,             // EMA smoothing (0=more lag, 1=raw)
  particleInterval:30,              // ms between particle spawns
  particleCount:   4,
  rainbowSpeed:    0.004,
};

// Finger landmark indices (MediaPipe hand-pose-detection)
const IDX_FINGER_TIP  = 8;  // Index fingertip
const IDX_FINGER_DIP  = 7;  // Index finger second joint
const IDX_FINGER_PIP  = 6;
const IDX_FINGER_MCP  = 5;
const THUMB_TIP        = 4;
const MIDDLE_TIP       = 12;
const RING_TIP         = 16;
const PINKY_TIP        = 20;
const WRIST            = 0;

// ── STATE ──────────────────────────────────────
let detector        = null;
let stream          = null;
let animFrameId     = null;
let isDrawing       = false;
let lastX           = null;
let lastY           = null;
let currentColor    = "#ff2d55";
let brushSize       = 6;
let isRainbow       = false;
let rainbowHue      = 0;
let useFrontCamera  = true;
let cameraVisible   = true;
let strokes         = [];         // [ { points, color, size } ]
let currentStroke   = null;
let particleTimer   = 0;
let smoothX         = null;
let smoothY         = null;

// ── DOM REFS ───────────────────────────────────
const splash          = document.getElementById("splash");
const appEl           = document.getElementById("app");
const startBtn        = document.getElementById("startBtn");
const video           = document.getElementById("video");
const drawCanvas      = document.getElementById("drawCanvas");
const pointerCanvas   = document.getElementById("pointerCanvas");
const drawCtx         = drawCanvas.getContext("2d");
const ptrCtx          = pointerCanvas.getContext("2d");
const statusDot       = document.getElementById("trackingStatus");
const statusText      = document.getElementById("statusText");
const gestureLabel    = document.getElementById("gestureLabel");
const clearBtn        = document.getElementById("clearBtn");
const undoBtn         = document.getElementById("undoBtn");
const saveBtn         = document.getElementById("saveBtn");
const flipBtn         = document.getElementById("flipBtn");
const cameraToggleBtn = document.getElementById("cameraToggleBtn");
const brushSizeInput  = document.getElementById("brushSize");
const brushPreview    = document.getElementById("brushPreview");
const saveModal       = document.getElementById("saveModal");
const saveDrawingOnly = document.getElementById("saveDrawingOnly");
const saveWithCamera  = document.getElementById("saveWithCamera");
const closeSaveModal  = document.getElementById("closeSaveModal");
const swatches        = document.querySelectorAll(".swatch");

// ── CANVAS RESIZE ──────────────────────────────
function resizeCanvases() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  [drawCanvas, pointerCanvas].forEach(c => {
    c.width  = w;
    c.height = h;
  });
  redrawAll();
}

window.addEventListener("resize", resizeCanvases);

// ── ENTRY ──────────────────────────────────────
startBtn.addEventListener("click", async () => {
  splash.style.animation = "fadeUp .4s ease reverse both";
  await delay(350);
  splash.classList.add("hidden");
  appEl.classList.remove("hidden");
  resizeCanvases();
  await startCamera();
  await loadModel();
  runDetection();
});

// ── CAMERA ─────────────────────────────────────
async function startCamera() {
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }

  const constraints = {
    video: {
      facingMode: useFrontCamera ? "user" : "environment",
      width:  { ideal: 1280 },
      height: { ideal: 720 },
    },
    audio: false,
  };

  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints);
    video.srcObject = stream;
    await video.play();
    setStatus("idle", "Camera ready — loading AI…");
  } catch (err) {
    setStatus("idle", "Camera error: " + err.message);
    console.error(err);
  }
}

flipBtn.addEventListener("click", async () => {
  useFrontCamera = !useFrontCamera;
  await startCamera();
});

cameraToggleBtn.addEventListener("click", () => {
  cameraVisible = !cameraVisible;
  video.style.opacity = cameraVisible ? "1" : "0";
});

// ── MODEL ──────────────────────────────────────
async function loadModel() {
  setStatus("idle", "Loading hand model…");
  try {
    const model   = handPoseDetection.SupportedModels.MediaPipeHands;
    const config  = {
      runtime:              "tfjs",
      modelType:            CFG.modelType,
      maxHands:             CFG.maxHands,
      detectorModelUrl:     undefined,
      landmarkModelUrl:     undefined,
    };
    detector = await handPoseDetection.createDetector(model, config);
    setStatus("found", "Hand model ready ✓");
  } catch (err) {
    setStatus("idle", "Model error: " + err.message);
    console.error(err);
  }
}

// ── DETECTION LOOP ─────────────────────────────
async function runDetection() {
  if (!detector || video.readyState < 2) {
    animFrameId = requestAnimationFrame(runDetection);
    return;
  }

  let hands = [];
  try {
    hands = await detector.estimateHands(video, { flipHorizontal: useFrontCamera });
  } catch (e) { /* skip frame */ }

  clearPointerCanvas();

  if (hands.length === 0) {
    setStatus("idle", "No hand detected");
    gestureLabel.textContent = "";
    stopDrawing();
  } else {
    const hand      = hands[0];
    const kps       = hand.keypoints;

    const fingerTip = kps[IDX_FINGER_TIP];
    const fingerDip = kps[IDX_FINGER_DIP];
    const thumbTip  = kps[THUMB_TIP];

    // Map keypoints to canvas coords (video is mirrored via CSS)
    const cw = drawCanvas.width;
    const ch = drawCanvas.height;
    const vw = video.videoWidth  || cw;
    const vh = video.videoHeight || ch;
    const scaleX = cw / vw;
    const scaleY = ch / vh;

    // Map all tips
    const tipX  = fingerTip.x * scaleX;
    const tipY  = fingerTip.y * scaleY;
    const dipX  = fingerDip.x * scaleX;
    const dipY  = fingerDip.y * scaleY;
    const thX   = thumbTip.x  * scaleX;
    const thY   = thumbTip.y  * scaleY;

    // Smooth with EMA
    if (smoothX === null) { smoothX = tipX; smoothY = tipY; }
    smoothX = lerp(smoothX, tipX, CFG.smoothingAlpha);
    smoothY = lerp(smoothY, tipY, CFG.smoothingAlpha);

    // ── GESTURE DETECTION ──────────────────────
    const gesture = detectGesture(kps, scaleX, scaleY);
    gestureLabel.textContent = gesture.label;

    if (gesture.shouldDraw) {
      setStatus("drawing", "Hand detected");
      handleDraw(smoothX, smoothY);
      drawGlowPointer(smoothX, smoothY, getActiveColor());
    } else {
      setStatus("found", "Hand detected");
      stopDrawing();
      drawGlowPointer(smoothX, smoothY, "rgba(255,255,255,0.6)");
    }
  }

  animFrameId = requestAnimationFrame(runDetection);
}

// ── GESTURE DETECTION ──────────────────────────
function detectGesture(kps, sx, sy) {
  const pt = (i) => ({ x: kps[i].x * sx, y: kps[i].y * sy });

  const indexTip  = pt(IDX_FINGER_TIP);
  const indexDip  = pt(IDX_FINGER_DIP);
  const indexPip  = pt(IDX_FINGER_PIP);
  const indexMcp  = pt(IDX_FINGER_MCP);
  const thumbTip  = pt(THUMB_TIP);
  const middleTip = pt(MIDDLE_TIP);
  const ringTip   = pt(RING_TIP);
  const pinkyTip  = pt(PINKY_TIP);
  const wrist     = pt(WRIST);

  // Is index finger raised? (tip higher than pip — in screen coords Y increases downward)
  const indexRaised  = indexTip.y < indexPip.y - 20;
  // Are other fingers curled?
  const middleCurled = middleTip.y > pt(10).y;  // middle pip
  const ringCurled   = ringTip.y   > pt(14).y;  // ring pip
  const pinkyCurled  = pinkyTip.y  > pt(18).y;  // pinky pip

  // Pinch = thumb and index close together
  const pinchDist = dist(thumbTip, indexTip);
  const handSize  = dist(wrist, indexMcp) || 100;
  const pinching  = pinchDist / handSize < 0.25;

  // Open hand = no fingers are clearly pointing
  const allRaised = !middleCurled && !ringCurled && !pinkyCurled;

  if (pinching) {
    return { shouldDraw: false, label: "PAUSE ✊" };
  }
  if (indexRaised && middleCurled && ringCurled && pinkyCurled) {
    return { shouldDraw: true, label: "DRAW ☝️" };
  }
  if (indexRaised && !middleCurled) {
    // Two+ fingers up = peace sign = stop drawing
    return { shouldDraw: false, label: "PEACE ✌️" };
  }
  if (allRaised) {
    return { shouldDraw: false, label: "OPEN ✋" };
  }

  return { shouldDraw: false, label: "" };
}

// ── DRAWING ────────────────────────────────────
function handleDraw(x, y) {
  if (!isDrawing) {
    isDrawing = true;
    currentStroke = { points: [{ x, y }], color: getActiveColor(), size: brushSize };
    strokes.push(currentStroke);
    lastX = x; lastY = y;
    return;
  }

  currentStroke.points.push({ x, y });

  // Draw smooth curve segment
  drawCtx.lineCap    = "round";
  drawCtx.lineJoin   = "round";
  drawCtx.lineWidth  = brushSize;

  const activeColor = getActiveColor();
  currentStroke.color = activeColor; // update to current for rainbow

  // Neon glow effect: draw wide soft stroke + sharp core
  drawCtx.shadowBlur  = brushSize * 3;
  drawCtx.shadowColor = activeColor;
  drawCtx.strokeStyle = activeColor;

  drawCtx.beginPath();
  if (currentStroke.points.length > 2) {
    const pts = currentStroke.points;
    const len = pts.length;
    drawCtx.moveTo(pts[len - 3].x, pts[len - 3].y);
    const cpX = (pts[len - 2].x + pts[len - 1].x) / 2;
    const cpY = (pts[len - 2].y + pts[len - 1].y) / 2;
    drawCtx.quadraticCurveTo(pts[len - 2].x, pts[len - 2].y, cpX, cpY);
  } else {
    drawCtx.moveTo(lastX, lastY);
    drawCtx.lineTo(x, y);
  }
  drawCtx.stroke();

  // Extra wide diffuse glow pass
  drawCtx.globalAlpha = 0.25;
  drawCtx.lineWidth   = brushSize * 3.5;
  drawCtx.stroke();
  drawCtx.globalAlpha = 1;
  drawCtx.shadowBlur  = 0;

  lastX = x; lastY = y;

  // Particles
  const now = Date.now();
  if (now - particleTimer > CFG.particleInterval) {
    spawnParticles(x, y, activeColor);
    particleTimer = now;
  }

  // Advance rainbow hue
  if (isRainbow) rainbowHue += CFG.rainbowSpeed * 360;
}

function stopDrawing() {
  if (isDrawing) {
    isDrawing = false;
    currentStroke = null;
    lastX = null; lastY = null;
  }
}

// ── POINTER CANVAS ─────────────────────────────
function clearPointerCanvas() {
  ptrCtx.clearRect(0, 0, pointerCanvas.width, pointerCanvas.height);
}

function drawGlowPointer(x, y, color) {
  const r = brushSize / 2 + 5;

  // Outer glow
  const grad = ptrCtx.createRadialGradient(x, y, 0, x, y, r * 3.5);
  grad.addColorStop(0,   color.replace(")", ", 0.6)").replace("rgb", "rgba").replace("rgba(", "rgba(") || colorToRgba(color, 0.6));
  grad.addColorStop(0.5, colorToRgba(color, 0.2));
  grad.addColorStop(1,   colorToRgba(color, 0));

  ptrCtx.beginPath();
  ptrCtx.arc(x, y, r * 3.5, 0, Math.PI * 2);
  ptrCtx.fillStyle = grad;
  ptrCtx.fill();

  // Core dot
  ptrCtx.beginPath();
  ptrCtx.arc(x, y, r * 0.55, 0, Math.PI * 2);
  ptrCtx.fillStyle = "#fff";
  ptrCtx.shadowBlur  = 10;
  ptrCtx.shadowColor = color;
  ptrCtx.fill();
  ptrCtx.shadowBlur  = 0;
}

// ── REDRAW ─────────────────────────────────────
function redrawAll() {
  drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
  strokes.forEach(stroke => {
    if (stroke.points.length < 2) return;
    drawCtx.lineCap    = "round";
    drawCtx.lineJoin   = "round";
    drawCtx.lineWidth  = stroke.size;
    drawCtx.strokeStyle = stroke.color;
    drawCtx.shadowBlur  = stroke.size * 3;
    drawCtx.shadowColor = stroke.color;
    drawCtx.beginPath();
    drawCtx.moveTo(stroke.points[0].x, stroke.points[0].y);
    for (let i = 1; i < stroke.points.length; i++) {
      const mp = {
        x: (stroke.points[i - 1].x + stroke.points[i].x) / 2,
        y: (stroke.points[i - 1].y + stroke.points[i].y) / 2,
      };
      drawCtx.quadraticCurveTo(stroke.points[i - 1].x, stroke.points[i - 1].y, mp.x, mp.y);
    }
    drawCtx.stroke();
    drawCtx.shadowBlur = 0;
  });
}

// ── PARTICLES ─────────────────────────────────
function spawnParticles(x, y, color) {
  const container = document.getElementById("app");
  // Convert canvas coords back to screen (canvas is CSS-mirror-scaled)
  const screenX = window.innerWidth - x;  // mirror
  const screenY = y;

  for (let i = 0; i < CFG.particleCount; i++) {
    const p   = document.createElement("div");
    const sz  = Math.random() * 6 + 2;
    const tx  = (Math.random() - 0.5) * 40 + "px";
    const ty  = (Math.random() - 1)   * 40 + "px";

    p.className = "particle";
    p.style.cssText = `
      width:${sz}px; height:${sz}px;
      left:${screenX}px; top:${screenY}px;
      background:${color};
      box-shadow: 0 0 ${sz * 2}px ${color};
      --tx:${tx}; --ty:${ty};
      transform:translate(-50%,-50%);
    `;
    container.appendChild(p);
    setTimeout(() => p.remove(), 650);
  }
}

// ── COLOR HELPERS ─────────────────────────────
function getActiveColor() {
  if (isRainbow) {
    rainbowHue = (rainbowHue + 0.8) % 360;
    return `hsl(${rainbowHue}, 100%, 60%)`;
  }
  return currentColor;
}

function colorToRgba(hex, alpha) {
  if (hex.startsWith("hsl")) {
    return hex.replace("hsl", "hsla").replace(")", `, ${alpha})`);
  }
  if (hex.startsWith("rgba")) return hex;
  if (hex.startsWith("rgb"))  return hex.replace("rgb", "rgba").replace(")", `, ${alpha})`);
  // hex → rgba
  let r = 255, g = 255, b = 255;
  if (hex.length === 4) {
    r = parseInt(hex[1]+hex[1], 16);
    g = parseInt(hex[2]+hex[2], 16);
    b = parseInt(hex[3]+hex[3], 16);
  } else if (hex.length >= 7) {
    r = parseInt(hex.slice(1,3), 16);
    g = parseInt(hex.slice(3,5), 16);
    b = parseInt(hex.slice(5,7), 16);
  }
  return `rgba(${r},${g},${b},${alpha})`;
}

// ── PALETTE UI ────────────────────────────────
swatches.forEach(sw => {
  sw.addEventListener("click", () => {
    swatches.forEach(s => s.classList.remove("active"));
    sw.classList.add("active");
    const c = sw.dataset.color;
    if (c === "rainbow") {
      isRainbow = true;
      currentColor = "#ff2d55";
    } else {
      isRainbow = false;
      currentColor = c;
    }
  });
});

brushSizeInput.addEventListener("input", () => {
  brushSize = parseInt(brushSizeInput.value);
  brushPreview.style.width  = brushSize + "px";
  brushPreview.style.height = brushSize + "px";
  brushPreview.style.boxShadow = `0 0 ${brushSize}px #fff`;
});
// init
brushPreview.style.width  = brushSize + "px";
brushPreview.style.height = brushSize + "px";
brushPreview.style.boxShadow = `0 0 ${brushSize}px #fff`;

// ── ACTIONS ───────────────────────────────────
clearBtn.addEventListener("click", () => {
  strokes = [];
  currentStroke = null;
  drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
});

undoBtn.addEventListener("click", () => {
  if (strokes.length > 0) {
    strokes.pop();
    redrawAll();
  }
});

saveBtn.addEventListener("click", () => {
  saveModal.classList.remove("hidden");
});

closeSaveModal.addEventListener("click", () => {
  saveModal.classList.add("hidden");
});

saveDrawingOnly.addEventListener("click", () => {
  saveModal.classList.add("hidden");
  // Transparent background canvas
  const offCanvas = document.createElement("canvas");
  offCanvas.width  = drawCanvas.width;
  offCanvas.height = drawCanvas.height;
  const offCtx = offCanvas.getContext("2d");
  offCtx.fillStyle = "#000";
  offCtx.fillRect(0, 0, offCanvas.width, offCanvas.height);
  offCtx.drawImage(drawCanvas, 0, 0);
  downloadCanvas(offCanvas, "airdraw");
});

saveWithCamera.addEventListener("click", () => {
  saveModal.classList.add("hidden");
  const offCanvas = document.createElement("canvas");
  offCanvas.width  = drawCanvas.width;
  offCanvas.height = drawCanvas.height;
  const offCtx = offCanvas.getContext("2d");

  // Draw mirrored video frame
  offCtx.save();
  offCtx.scale(-1, 1);
  offCtx.drawImage(video, -offCanvas.width, 0, offCanvas.width, offCanvas.height);
  offCtx.restore();

  // Draw strokes on top (already mirrored in drawCanvas)
  offCtx.drawImage(drawCanvas, 0, 0);
  downloadCanvas(offCanvas, "airdraw-cam");
});

function downloadCanvas(canvas, name) {
  const ts   = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const link = document.createElement("a");
  link.download = `${name}-${ts}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}

// ── STATUS HELPER ─────────────────────────────
function setStatus(state, text) {
  statusDot.className  = "status-dot " + state;
  statusText.textContent = text;
}

// ── UTILS ─────────────────────────────────────
function lerp(a, b, t) { return a + (b - a) * t; }
function dist(p1, p2) {
  return Math.hypot(p1.x - p2.x, p1.y - p2.y);
}
function delay(ms) { return new Promise(r => setTimeout(r, ms)); }
