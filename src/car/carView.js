import { CAMOUFLAGE, applyCamouflage } from './models/camouflage.js?v=1.10.0';
// DriveHUD V1.6 — 車模視圖（Worker B / B2 展示廳升級）
// createCarView(canvas, { model, color, headlights, darkMode, compact, quality })
//   → { setSpeedKmh, setColor, setHeadlights, setModel, setCompact, setDarkMode, resize, dispose, getInfo }
//   （額外：setQuality('high'|'low')，供之後 config 切換；不影響既有介面）
// 固定視角：相機位於車頭左前方 45°、略高於車頂，看向車身中心；不提供旋轉。
// quality 'high'（預設）：反射地板 + 半解析度 Bloom + ACES；'low'：關閉後處理與反射。
// 背景為展示廳漸層（四邊淡出成透明），compact 時縮成右上角小視窗；pixelRatio 上限 2。
import * as THREE from '../../vendor/three.module.js';
import { MODELS, getModel, loadModelModule } from './models/index.js?v=1.10.0';
import { countTriangles } from './models/parts.js?v=1.10.0';
import { createStage } from './stage.js?v=1.10.0';

const WHEEL_RADIUS_M = 0.33; // 輪徑 0.66 m（以此換算角速度）
// 視角方位角（由車頭 +Z 起算、朝車身左側 +X 為正）：前 45°、正面、後 45°、正後方、上方（由左側上方俯視）
const VIEW_AZ = { front: Math.PI / 4, head: 0, side: Math.PI / 2, rear: Math.PI * 3 / 4, back: Math.PI, 'right-rear': -Math.PI * 3 / 4, top: Math.PI / 2 };
const VIEW_EL = { top: 1 };          // 俯視程度 0–1，沒列的視角是 0
const TOP_ELEV = 1.36;               // 俯視的仰角（約 78°；不到 90° 才有穩定的畫面上方）
const EL_SPEED = 2.2;                // 俯視程度的變化速度（1/s）
const VIEW_SPEED = 3.2;
const ORBIT_SPEED = Math.PI / 6; // 視角轉換的角速度（rad/s）
const COMPACT_SCALE = 0.4;
const COMPACT_MS = 280;
const DOOR_MS = 700;
const DOOR_LOCK_MPS = 5 / 3.6; // 車速到 5 km/h 才鎖門；低於這個值視為停車（GPS 靜止時也會回報零星的小車速）
const MAX_PIXEL_RATIO_HIGH = 1.5;
const MAX_PIXEL_RATIO_LOW = 1;
const FRAME_INTERVAL_MS_HIGH = 1000 / 30;
const FRAME_INTERVAL_MS_LOW = 1000 / 24;
const MODEL_CACHE_MAX = 4; // 快取的車模數（含目前這台）；馬車最大，約 10 萬三角形

function boxCorners(min, max) {
  return [min.x,max.x].flatMap(x=>[min.y,max.y].flatMap(y=>[min.z,max.z].map(z=>new THREE.Vector3(x,y,z))));
}

// Use a common road-vehicle scale, while giving the carriage its original longer framing.
const ROAD_FRAMING = new THREE.Vector3(1.67,1.04,2.54);
const CARRIAGE_FRAMING = [
  new THREE.Vector3(2.12,1.63,3.25), new THREE.Vector3(1.84,1.44,4.35),
].map(halfSize=>boxCorners(halfSize.clone().negate(),halfSize));
const ROAD_ENVELOPE = boxCorners(ROAD_FRAMING.clone().negate(),ROAD_FRAMING);
const TAU = Math.PI * 2;
const wrapAngle = angle => THREE.MathUtils.euclideanModulo(angle+Math.PI,TAU)-Math.PI;

const TEXTURE_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'alphaMap', 'bumpMap', 'specularMap', 'lightMap'];

function disposeObject(root, envTex = null) {
  const mats = new Set();
  const geos = new Set();
  const texs = new Set();
  root.traverse((o) => {
    if (o.geometry) geos.add(o.geometry);
    if (o.material) {
      for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
        mats.add(m);
        for (const slot of TEXTURE_SLOTS) {
          const t = m[slot];
          if (t && t.isTexture && t !== envTex) texs.add(t);
        }
      }
    }
    if (o.isLight && o.dispose) o.dispose();
  });
  texs.forEach((t) => t.dispose());
  geos.forEach((g) => g.dispose());
  mats.forEach((m) => m.dispose());
}

export function createCarView(canvas, opts = {}) {
  const state = {
    modelId: getModel(opts.model).id,
    color: opts.color || '#c8102e',
    headlights: !!opts.headlights,
    darkMode: !!opts.darkMode,
    compact: !!opts.compact,
    quality: opts.quality === 'low' ? 'low' : 'high',
    view: VIEW_AZ[opts.view] != null ? opts.view : 'front',
    scene: ['studio', 'mountain', 'city', 'track', 'coast'].includes(opts.scene) ? opts.scene : 'studio',
    time: ['auto', 'day', 'night'].includes(opts.time) ? opts.time : 'auto',
    az: VIEW_AZ[opts.view] != null ? VIEW_AZ[opts.view] : VIEW_AZ.front,
    el: VIEW_EL[opts.view] || 0,
    orbiting: false,
    jetPreview: false,
    speedMps: 0, turn: 0, turnTarget: 0,
    doorsOpen: false,
    doorT: 0, // 0 = 關，1 = 全開
    fx: false, // 車模自己的動畫（例如噴焰）還沒結束
    compactT: opts.compact ? 1 : 0, // 0 = 全尺寸，1 = compact
    paused: !!opts.paused,
    triangles: 0,
  };

  const pixelRatio = () => Math.min(window.devicePixelRatio || 1, state.quality === 'low' ? MAX_PIXEL_RATIO_LOW : MAX_PIXEL_RATIO_HIGH);

  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'default' });
  renderer.setClearColor(0x000000, 0);
  renderer.autoClear = false;
  renderer.shadowMap.enabled = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(pixelRatio());
  renderer.info.autoReset = false; // 一幀含多個 pass：手動歸零，getInfo 才是整幀統計

  const stage = createStage(renderer, { quality: state.quality });
  const { scene, camera } = stage;
  let car = null; // build() 的回傳值
  let carBox = new THREE.Box3();

  // A longitudinal silhouette avoids framing empty corners of a tall antenna or a long horse team.
  let outline=[];
  function captureOutline(c, box) {
    const bins=Array.from({length:20},()=>new THREE.Box3());
    const v=new THREE.Vector3(),length=Math.max(.01,box.max.z-box.min.z);
    c.group.updateMatrixWorld(true);
    c.group.traverseVisible(m=>{
      const pos=m.geometry?.attributes.position;
      if(!pos) return;
      for(let i=0;i<pos.count;i++){
        v.fromBufferAttribute(pos,i).applyMatrix4(m.matrixWorld);
        const bin=Math.min(19,Math.max(0,Math.floor(20*(v.z-box.min.z)/length)));
        bins[bin].expandByPoint(v);
      }
    });
    const points=[];
    for(const b of bins) if(!b.isEmpty()){
      for(const x of [b.min.x,b.max.x]) for(const y of [b.min.y,b.max.y]) for(const z of [b.min.z,b.max.z]) points.push(new THREE.Vector3(x,y,z));
    }
    return points;
  }
  const subjectBounds=new THREE.Box3();
  function fitCamera() {
    if (!car) return;
    const corners = outline;
    const center = carBox.getCenter(new THREE.Vector3());
    const frameBox=subjectBounds.setFromPoints(corners);
    const exhaust=car.meta?.id==='darkknight' ? 1.25 : .9;
    if(car.setJetPreview) frameBox.min.z=Math.min(frameBox.min.z,carBox.min.z-exhaust);
    if(stage.outdoor) stage.setSubjectBounds(frameBox.clone().expandByScalar(.45));
    const az = state.az;
    const target = center.clone();
    const e = state.el * state.el * (3 - 2 * state.el);
    const elevation=THREE.MathUtils.lerp(stage.outdoor ? .105 : .17,TOP_ELEV,e);
    const back=new THREE.Vector3(Math.sin(az)*Math.cos(elevation),Math.sin(elevation),Math.cos(az)*Math.cos(elevation));
    const right=new THREE.Vector3(back.z,0,-back.x).normalize(), up=new THREE.Vector3().crossVectors(back,right);
    const v=new THREE.Vector3(), tanY=Math.tan(THREE.MathUtils.degToRad(camera.fov/2));
    const tanX=tanY*camera.aspect;
    const isCarriage=state.modelId==='carriage';
    const controlSpace=!state.compact && canvas.clientHeight ? Math.min(.24,44/canvas.clientHeight) : 0;
    const horizontal=isCarriage ? Math.min(.84,1.85/camera.aspect) : .87;
    const vertical=isCarriage ? .82 : .88-controlSpace;
    function project(p) {
      return [p.dot(right)/tanX,p.dot(up)/tanY,p.dot(back)];
    }
    function span(points,distance){
      let left=Infinity,right=-Infinity,bottom=Infinity,top=-Infinity;
      for(const [x,y,z] of points){
        const depth=Math.max(.001,distance-z);
        left=Math.min(left,x/depth);right=Math.max(right,x/depth);
        bottom=Math.min(bottom,y/depth);top=Math.max(top,y/depth);
      }
      return {left,right,bottom,top};
    }
    const projected=corners.map(p=>project(v.copy(p).sub(target)));
    if(car.setJetPreview) {
      for(const x of [-.76,.76]) for(const y of [.30,.96]) {
        projected.push(project(v.set(x,y,frameBox.min.z).sub(target)));
      }
    }
    const envelopes=isCarriage ? CARRIAGE_FRAMING.map(points=>points.map(project))
      : [ROAD_ENVELOPE.map(project),projected];
    let near=isCarriage ? 6 : 3.15;
    let far=6+14/Math.min(horizontal*tanX,vertical*tanY);
    for(let i=0;i<16;i++){
      const mid=(near+far)/2;
      const fits=envelopes.every(points=>{
        const b=span(points,mid);
        return b.right-b.left<=2*horizontal && b.top-b.bottom<=2*vertical;
      });
      if(fits) far=mid;
      else near=mid;
    }
    camera.position.copy(target).addScaledVector(back,far);
    camera.lookAt(target);
    camera.updateMatrixWorld();
    camera.updateProjectionMatrix();
    const bounds=span(projected,far);
    camera.projectionMatrix.elements[8]=(bounds.left+bounds.right)/2;
    camera.projectionMatrix.elements[9]=(bounds.bottom+bounds.top)/2-(isCarriage?0:controlSpace);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    if (stage.outdoor) { // 地平線：沿視線水平方向極遠處、高度 0 的點
      const f = new THREE.Vector3(target.x - camera.position.x, 0, target.z - camera.position.z).normalize();
      const h = new THREE.Vector3(camera.position.x + f.x * 5000, 0, camera.position.z + f.z * 5000).project(camera);
      stage.setHorizon(Math.min(h.y, 4)); // 俯視時地平線在畫面上方之外
    }
  }

  function applyHeadlights() {
    if (!car) return;
    const on = state.headlights;
    new Set(car.headlights.meshes.map((m) => m.material)).forEach((m) => { m.emissiveIntensity = on ? (car.headlights.emission ?? 7) : 0.08; });
    new Set((car.headlights.drl || []).map((m) => m.material)).forEach((m) => { m.emissiveIntensity = on ? 5.0 : 1.4; });
    new Set(car.taillights.map((m) => m.material)).forEach((m) => { m.emissiveIntensity = on ? 4.0 : 0.7; });
    for (const spot of car.headlights.spots || [car.headlights.light]) {
      spot.intensity = on ? (car.headlights.intensity ?? (car.headlights.beam ? 70 : 40)) : 0;
    }
    stage.setHeadlights(on && car.headlights.roadBeam !== false);
  }

  function applyDoors() {
    if (!car || !car.doors) return;
    const e = state.doorT * state.doorT * (3 - 2 * state.doorT);
    for (const d of car.doors) d.pivot.quaternion.setFromAxisAngle(d.axis, d.sign * d.max * e);
  }

  function applyColor() {
    if (!car) return;
    const metallic = ['#c9a44f', '#c8d0d5'].includes(state.color);
    const palette = CAMOUFLAGE[state.color];
    car.bodyMaterials.forEach((m) => {
      applyCamouflage(THREE,m,palette);
      m.color.set(state.color);
      m.userData.baseMetalness ??= m.metalness;
      m.userData.baseRoughness ??= m.roughness;
      m.metalness = metallic ? Math.max(.78, m.userData.baseMetalness) : palette ? .16 : m.userData.baseMetalness;
      m.roughness = metallic ? Math.min(.27, m.userData.baseRoughness) : palette ? .56 : m.userData.baseRoughness;
    });
  }

  // 時段「自動」跟隨頁面明暗；頁面明暗另外決定畫面外圈的收斂色
  function applyDarkMode() {
    const night = state.time === 'auto' ? state.darkMode : state.time === 'night';
    stage.setLook({ scene: state.scene, night, pageDark: state.darkMode });
    fitCamera();
  }

  // ── 車款快取與切換 ──
  // 建好的車模留在記憶體（最多 MODEL_CACHE_MAX 台，最近使用優先），換回來時不必重建幾何、重編 shader、重烤陰影。
  // 沒快取的車款：畫布先淡出（合成器執行，不受主執行緒阻塞影響），在看不見時建模並先畫一幀編譯 shader，再淡入。
  const cache = new Map(); // id → { id, car, carBox, outline, triangles }
  let switching = false, pendingId = null, swapAnim = null;
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
  const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  function buildEntry(id, mod) {
    const def = getModel(id);
    const c = mod.build(THREE, { color: state.color });
    c.group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(c.group, true);
    const points = captureOutline(c, box);
    for (const d of c.doors || []) d.pivot.quaternion.setFromAxisAngle(d.axis, d.sign * d.max);
    points.push(...captureOutline(c, box));
    for (const door of c.doors || []) {
      // The widest point of a door can be halfway through its sweep.
      for (const progress of [.25, .5, .75]) {
        door.pivot.quaternion.setFromAxisAngle(door.axis, door.sign * door.max * progress);
        const bounds = new THREE.Box3().setFromObject(door.pivot);
        if (!bounds.isEmpty()) points.push(...boxCorners(bounds.min, bounds.max));
      }
    }
    for (const d of c.doors || []) d.pivot.quaternion.identity();
    if (c.framingBounds) points.push(...boxCorners(c.framingBounds.min, c.framingBounds.max));
    c.group.updateMatrixWorld(true);
    return { id: def.id, car: c, carBox: box, outline: points, triangles: countTriangles(c.group) };
  }

  function getEntry(id, mod = null) {
    const key = getModel(id).id;
    let e = cache.get(key);
    if (e) { cache.delete(key); cache.set(key, e); return e; } // 最近使用移到最後
    e = buildEntry(key, mod);
    cache.set(key, e);
    for (const [k, old] of cache) {
      if (cache.size <= MODEL_CACHE_MAX) break;
      if (old.car === car || k === key) continue;
      cache.delete(k);
      disposeObject(old.car.group, scene.environment);
      stage.releaseCar(k);
    }
    return e;
  }

  function activate(entry) {
    if (car && car !== entry.car) {
      car.setJetPreview?.(false);
      scene.remove(car.group);
    }
    car = entry.car;
    carBox = entry.carBox;
    outline = entry.outline;
    state.fx = false;
    state.jetPreview = false;
    car.setJetPreview?.(false);
    state.doorsOpen = false;
    state.doorT = 0;
    state.modelId = entry.id;
    state.triangles = entry.triangles;
    if (car.group.parent !== scene) scene.add(car.group);
    applyDoors();
    car.group.updateMatrixWorld(true);
    applyColor();
    applyHeadlights();
    stage.setCar(car.group, carBox, car.headlights, entry.id);
    fitCamera();
  }

  const canAnimate = () => !state.paused && inView && pageVisible() && canvas.clientWidth > 0 && canvas.clientHeight > 0
    && typeof canvas.animate === 'function' && !reducedMotion();

  function fadeIn(from = 0) {
    if (typeof canvas.animate !== 'function') return;
    swapAnim?.cancel();
    swapAnim = canvas.animate([{ opacity: from }, { opacity: 1 }], { duration: reducedMotion() ? 0 : 200, easing: 'ease-out' });
    swapAnim.onfinish = () => { swapAnim = null; };
  }

  function runAsyncSwitch(animateOut) {
    const targetId = pendingId;
    if (!targetId || disposed) return;
    switching = true;
    onChange();

    let outAnim = null;
    let animDone = Promise.resolve();
    if (animateOut && canAnimate()) {
      swapAnim?.cancel();
      outAnim = canvas.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-in', fill: 'forwards' });
      swapAnim = outAnim;
      animDone = new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          resolve();
        };
        outAnim.onfinish = finish;
        const guard = setTimeout(finish, 600); // 畫面被藏起來時動畫可能不會結束
      });
    }

    const modPromise = cache.has(targetId) ? Promise.resolve(null) : loadModelModule(targetId);

    Promise.all([modPromise, animDone]).then(([mod]) => {
      if (disposed) return;
      if (pendingId && pendingId !== targetId) {
        if (outAnim) {
          if (swapAnim === outAnim) swapAnim = null;
          outAnim.cancel();
        }
        runAsyncSwitch(false);
        return;
      }
      pendingId = null;
      const entry = getEntry(targetId, mod);
      activate(entry);
      if (animateOut && cssW && cssH && !state.paused && !contextLost) stage.render(viewportRect()); // 畫布透明時先畫一幀：shader 編譯發生在這裡
      kick();
      switching = false;
      if (outAnim) {
        if (swapAnim === outAnim) swapAnim = null;
        outAnim.cancel();
        fadeIn(0);
      } else if (canAnimate()) {
        fadeIn(.35);
      }
      onChange();
    }).catch((err) => {
      console.warn('載入車款模組失敗', targetId, err);
      if (disposed) return;
      if (pendingId === targetId) pendingId = null;
      switching = false;
      if (outAnim) {
        if (swapAnim === outAnim) swapAnim = null;
        outAnim.cancel();
        fadeIn(0);
      }
      onChange();
    });
  }

  function setModel(id) {
    const key = getModel(id).id;
    if (key === (pendingId ?? state.modelId)) return;
    pendingId = key;
    if (switching) return; // 進行中的切換結束時會換成最新選擇
    if (cache.has(key)) {
      pendingId = null;
      activate(getEntry(key));
      if (canAnimate()) fadeIn(.35);
      kick();
      onChange();
      return;
    }
    runAsyncSwitch(canAnimate());
  }

  // ── 尺寸與 compact 視窗 ──
  let cssW = 0, cssH = 0, cssPr = 0;
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const pr = pixelRatio();
    // 尺寸沒變就不重設：canvas.width 一被指定（即使同值）就會清空並重新配置繪圖緩衝。
    if (w === cssW && h === cssH && pr === cssPr) { kick(); return; }
    cssPr = pr;
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false);
    cssW = w; cssH = h;
    stage.setSize(w, h, pr);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    fitCamera();
    kick();
  }

  function viewportRect() {
    const t = state.compactT;
    const e = t * t * (3 - 2 * t);
    const s = 1 - (1 - COMPACT_SCALE) * e;
    const vw = cssW * s, vh = cssH * s;
    const margin = Math.min(cssW, cssH) * 0.03 * e;
    return { x: cssW - vw - margin, y: margin, w: vw, h: vh }; // 原點左下：靠右下
  }

  // ── 動畫迴圈：畫面不可見時暫停；靜止且無變化時也停 ──
  let raf = 0, lastT = 0, dirty = true, inView = true, disposed = false, contextLost = false;
  const pageVisible = () => typeof document === 'undefined' || !document.hidden;

  function needsFrames() {
    const target = state.compact ? 1 : 0;
    return state.orbiting || state.turn !== state.turnTarget || state.speedMps > 0 || state.fx || state.compactT !== target || state.az !== VIEW_AZ[state.view] || state.el !== (VIEW_EL[state.view] || 0) || state.doorT !== (state.doorsOpen ? 1 : 0) || dirty;
  }

  function frame(now) {
    raf = 0;
    if (disposed || contextLost || state.paused || !inView || !pageVisible()) { lastT = 0; return; }
    const frameInterval = state.quality === 'low' ? FRAME_INTERVAL_MS_LOW : FRAME_INTERVAL_MS_HIGH;
    if (!dirty && lastT && (now - lastT) < frameInterval) {
      raf = requestAnimationFrame(frame);
      return;
    }
    const dt = lastT ? Math.min(0.1, (now - lastT) / 1000) : 0;
    lastT = now;

    if (car) {
      if (state.speedMps > 0) {
        for (const w of car.wheels) w.rotation.x = (w.rotation.x + state.speedMps * dt / (w.userData.radius || WHEEL_RADIUS_M)) % (Math.PI * 2);
      }
      state.turn = THREE.MathUtils.damp(state.turn,state.turnTarget,6,dt);
      if (Math.abs(state.turn-state.turnTarget)<.001) state.turn=state.turnTarget;
      for (const w of car.wheels) if(w.position.z>0) {
        w.rotation.order='YXZ'; w.rotation.y=state.turn;
      }
      car.group.rotation.y=state.turn*.20;
    }
    const azTarget = VIEW_AZ[state.view], elTarget = state.orbiting ? 0 : (VIEW_EL[state.view] || 0);
    if (state.orbiting || state.az !== azTarget || state.el !== elTarget) {
      if (state.orbiting) {
        state.az = wrapAngle(state.az + ORBIT_SPEED * dt);
      } else {
        const step = VIEW_SPEED * dt, diff = wrapAngle(azTarget - state.az);
        state.az = Math.abs(diff) <= step ? azTarget : wrapAngle(state.az + Math.sign(diff) * step);
      }
      const es = EL_SPEED * dt, ed = elTarget - state.el;
      state.el = Math.abs(ed) <= es ? elTarget : state.el + Math.sign(ed) * es;
      fitCamera();
    }
    const doorTarget = state.doorsOpen ? 1 : 0;
    if (car && car.doors && state.doorT !== doorTarget) { // 車門開合
      const step = dt * 1000 / DOOR_MS;
      state.doorT = doorTarget > state.doorT ? Math.min(1, state.doorT + step) : Math.max(0, state.doorT - step);
      applyDoors();
    }
    stage.update(dt, state.speedMps);
    state.fx = !!(car && car.animate && car.animate(dt, state.speedMps));
    const target = state.compact ? 1 : 0;
    if (state.compactT !== target) {
      const step = dt * 1000 / COMPACT_MS;
      state.compactT = target > state.compactT ? Math.min(target, state.compactT + step) : Math.max(target, state.compactT - step);
    }

    if (cssW && cssH) {
      renderer.info.reset();
      stage.render(viewportRect());
      lastStats = { drawCalls: renderer.info.render.calls, frameTriangles: renderer.info.render.triangles };
    }
    frames++;
    dirty = false;
    if (needsFrames()) raf = requestAnimationFrame(frame);
    else lastT = 0;
  }
  let frames = 0;
  let lastStats = { drawCalls: 0, frameTriangles: 0 };

  function kick() {
    dirty = true;
    if (!raf && !disposed && !contextLost && !state.paused && inView && pageVisible()) raf = requestAnimationFrame(frame);
  }

  function setPaused(on) {
    const next = !!on;
    if (next === state.paused) return;
    state.paused = next;
    if (next) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      lastT = 0;
    } else {
      resize();
      kick();
    }
  }

  let io = null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver((entries) => {
      inView = entries.some((e) => e.isIntersecting);
      if (inView) kick();
    });
    io.observe(canvas);
  }
  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => resize());
    ro.observe(canvas);
  }
  const onVis = () => { if (pageVisible()) kick(); };
  document.addEventListener('visibilitychange', onVis);

  const onContextLost = (e) => {
    e.preventDefault();
    contextLost = true;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    lastT = 0;
    onChange();
  };
  const onContextRestored = () => {
    if (disposed) return;
    contextLost = false;
    for (const e of cache.values()) {
      e.car.group.traverse((o) => {
        if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { m.needsUpdate = true; });
      });
    }
    stage.restore();
    if (car) stage.setCar(car.group, carBox, car.headlights, state.modelId);
    cssPr = 0;
    resize();
    kick();
    onChange();
  };
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  function dispose() {
    disposed = true;
    swapAnim?.cancel();
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    io?.disconnect();
    ro?.disconnect();
    document.removeEventListener('visibilitychange', onVis);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    if (car) scene.remove(car.group);
    for (const e of cache.values()) disposeObject(e.car.group, scene.environment);
    cache.clear();
    car = null;
    stage.dispose();
    disposeObject(scene);
    renderer.dispose();
  }

  // ── 初始化 ──
  try {
    applyDarkMode();
    canvas.classList.toggle('car-compact', state.compact);
    resize();
    pendingId = state.modelId;
    switching = true;
    loadModelModule(state.modelId).then((mod) => {
      if (disposed) return;
      if (pendingId && pendingId !== state.modelId) {
        runAsyncSwitch(false);
        return;
      }
      pendingId = null;
      switching = false;
      activate(getEntry(state.modelId, mod));
      resize();
      kick();
      onChange();
    }).catch((err) => {
      console.warn('載入初始車款失敗', state.modelId, err);
      if (disposed) return;
      pendingId = null;
      switching = false;
      onChange();
    });
  } catch (error) {
    dispose();
    throw error;
  }

  function canPreviewJet() { return !!car?.setJetPreview && state.speedMps === 0; }

  function setJetPreview(on) {
    state.jetPreview = !!on && canPreviewJet();
    car?.setJetPreview?.(state.jetPreview);
    kick();
    return state.jetPreview;
  }

  return {
    setTurn(angle) { state.turnTarget=angle; kick(); },
    setSpeedKmh(v) {
      const k = Number(v);
      state.speedMps = Number.isFinite(k) && k > 0 ? k / 3.6 : 0;
      if (state.speedMps > 0 && state.jetPreview) setJetPreview(false);
      if (state.speedMps >= DOOR_LOCK_MPS) state.doorsOpen = false; // 開始行駛就關門
      kick();
    },
    setColor(hex) { state.color = hex; applyColor(); kick(); },
    setHeadlights(on) { state.headlights = !!on; applyHeadlights(); kick(); },
    setModel,
    /** 正在淡出／建模中：車門、噴射、視角等操作暫停，避免作用在即將被換掉的車上。 */
    get switching() { return switching; },
    get contextLost() { return contextLost; },
    get modelId() { return pendingId ?? state.modelId; },
    canPreviewJet,
    setJetPreview,
    get jetPreviewActive() { return state.jetPreview; },
    hasDoors() { return !!(car && car.doors && car.doors.length); },
    get doorsOpen() { return state.doorsOpen; },
    get doorsLocked() { return state.speedMps >= DOOR_LOCK_MPS; },
    setDoors(open) {
      state.doorsOpen = !!open && !!(car && car.doors && car.doors.length) && state.speedMps < DOOR_LOCK_MPS;
      kick();
      return state.doorsOpen;
    },
    setOrbit(on) { state.orbiting = !!on; kick(); },
    get orbiting() { return state.orbiting; },
    setView(v) { if (VIEW_AZ[v] != null && v !== state.view) { state.view = v; kick(); } },
    setScene(s) { if (['studio', 'mountain', 'city', 'track', 'coast'].includes(s) && s !== state.scene) { state.scene = s; applyDarkMode(); kick(); } },
    setTime(t) { if (['auto', 'day', 'night'].includes(t) && t !== state.time) { state.time = t; applyDarkMode(); kick(); } },
    setCompact(on) {
      state.compact = !!on;
      canvas.classList.toggle('car-compact', state.compact);
      kick();
    },
    setDarkMode(on) { state.darkMode = !!on; applyDarkMode(); kick(); },
    setQuality(v) {
      const next = v === 'low' ? 'low' : 'high';
      if (next === state.quality) return;
      state.quality = next;
      stage.setQuality(state.quality);
      if (car) stage.setCar(car.group, carBox, car.headlights, state.modelId);
      resize();
      kick();
    },
    setPaused,
    resize,
    getInfo() {
      return {
        model: state.modelId, cachedModels: [...cache.keys()], switching, contextLost, triangles: state.triangles, compact: state.compact, speedMps: state.speedMps,
        azimuth: state.az, orbiting: state.orbiting, steeringRad: state.turn, models: MODELS.map((m) => m.id), quality: state.quality, view: state.view, scene: state.scene, time: state.time, paused: state.paused, frames, ...lastStats,
      };
    },
    dispose,
  };
}
