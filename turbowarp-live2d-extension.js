/**
 * TurboWarp Live2D 拡張機能 (非サンドボックス カスタム拡張機能)
 * Version: 1.2.1 (最重要修正: drawableID参照誤り — skinがスプライトに割り当てられず表示されない問題 / メニューを全モデル統合に変更)
 *
 * 「TurboWarp用Live2Dカスタム拡張機能仕様書」の実装。
 * Live2D Cubism 4/5 モデル (.model3.json / .moc3) を
 * Scratch スプライト (BitmapSkin) として表示・制御する。
 *
 * 構成:
 *   - オフスクリーン PixiJS v6 レンダラー (TurboWarp本体のPixiJSと独立)
 *   - pixi-live2d-display 0.4.0 + Cubism Core (Live2D公式CDNから直接読み込み)
 *   - MediaPipe FaceLandmarker によるフェイストラッキング (カメラ映像・推論結果は外部送信しない)
 *
 * ライセンスに関する注意:
 *   Cubism Core (live2dcubismcore.min.js) は Live2D 専有ライセンスのため
 *   再配布せず、必ず公式CDNから読み込む。読み込むモデルの利用規約は
 *   利用者自身が確認する責任を負う。個人利用を想定。
 *
 * 配布形態: 本ファイル単体で動作 (依存ライブラリは実行時にCDNから取得)
 */
(function (Scratch) {
  'use strict';

  if (!Scratch.extensions.unsandboxed) {
    throw new Error(
      '[Live2D] この拡張機能は非サンドボックスモードで読み込んでください。' +
      '「カスタム拡張機能を追加」→コード貼り付け→「サンドボックスなしで実行」を選択するか、' +
      'localhost:8000 のURLから読み込んでください。'
    );
  }

  /* ==================== 定数 ==================== */

  const EXT_VERSION = '1.2.2';

  // 外部依存 (仕様書 第4.3節 / 第8.4節)。読み込み先は固定であり利用者入力では変更できない。
  const CDN_URLS = {
    pixi: 'https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js',
    // Cubism Core は Live2D 専有ライセンスのため必ず公式CDNから直接読み込む (再配布不可)
    core: 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js',
    plld: 'https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js',
    jszip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js',
    tasksVision: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs',
    tasksWasm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm',
    faceModel: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  };

  // 動作確認済みサンプルモデル (Live2D公式 CubismWebSamples / Cubism 4、jsDelivr = CORS対応)
  const SAMPLE_MODEL_URL =
    'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@master/Samples/Resources/Haru/Haru.model3.json';

  const DEFAULT_QUALITY = 512;
  const QUALITY_OPTIONS = [256, 512, 768, 1024];
  const STAGE_HEIGHT = 360; // Scratch ステージの高さ (単位)

  // フェイストラッキングの調整テーブル。
  // モデルやカメラ環境によって向きが逆になる場合は、対応する符号を -1 に変更する。
  const TRACK_TUNE = { angleX: 1, angleY: 1, angleZ: -1, bodyX: 1, bodyY: -1 };
  const HEAD_RANGE = 30;    // ParamAngleX/Y/Z の振れ幅 (度)
  const BODY_RANGE = 10;    // ParamBodyAngleX/Y の振れ幅 (度)
  const BODY_DAMP = 0.5;    // 体角度の減衰係数 (仕様書 表5)

  // フェイストラッキングのマッピング対象パラメータ (仕様書 表5)
  const TRACK_PARAMS = {
    angle: ['ParamAngleX', 'ParamAngleY', 'ParamAngleZ'],
    body: ['ParamBodyAngleX', 'ParamBodyAngleY'],
  };

  /* ==================== 言語 ==================== */

  const LANG = (typeof navigator !== 'undefined' && navigator.language || '').toLowerCase().indexOf('ja') === 0 ? 'ja' : 'en';
  const t = (ja, en) => (LANG === 'ja' ? ja : en);

  /* ==================== 状態 ==================== */

  // ブロックを実行したスプライト (RenderedTarget) ごとの状態。spec: 同時1体/スプライト
  const states = new Map(); // target.id -> state
  let activeState = null;   // 最近読み込まれたモデル (動的メニューのソース)
  let lastError = '';
  let loopRunning = false;
  let loopPaused = false;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function setLastError(msg) {
    lastError = String(msg);
    console.error('[Live2D] ' + lastError);
  }

  function warnNoModel(op) {
    console.warn('[Live2D] モデルが読み込まれていないため、ブロック ' + op + ' は無視されました。');
  }

  /* ==================== ライブラリ読み込み ==================== */

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = url;
      el.async = false;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error('スクリプトの読み込みに失敗しました: ' + url));
      document.head.appendChild(el);
    });
  }

  // pixi-live2d-display 0.4.0 の ZipLoader は static メソッドが空実装のため、
  // JSZip アダプタを実装する (公式 live2d-viewer-web と同一の構成)。
  function installZipAdapter() {
    const Z = window.PIXI && window.PIXI.live2d && window.PIXI.live2d.ZipLoader;
    if (!Z || Z.__zipAdapterInstalled) return;
    Z.__zipAdapterInstalled = true;
    Z.zipReader = (data) => window.JSZip.loadAsync(data);
    Z.readText = (jsZip, path) => {
      const file = jsZip.file(path);
      if (!file) throw new Error('Cannot find file in zip: ' + path);
      return file.async('text');
    };
    Z.getFilePaths = (jsZip) => {
      const paths = [];
      jsZip.forEach((relativePath) => paths.push(relativePath));
      return Promise.resolve(paths);
    };
    Z.getFiles = (jsZip, paths) =>
      Promise.all(paths.map(async (path) => {
        const fileName = path.slice(path.lastIndexOf('/') + 1);
        const blob = await jsZip.file(path).async('blob');
        // FileLoader が File の配列を要求するため、File でラップする
        // (webkitRelativePath は ZipLoader.unzip が後から付与する)
        return new File([blob], fileName);
      }));
    Z.releaseReader = () => {};
  }

  // よくあるエラーを日本語のヒント付きに変換する
  function friendlyError(e) {
    const msg = String((e && e.message) || e);
    if (/network error/i.test(msg)) {
      return 'ネットワークエラー。URL先がCORSを許可しているか (GitHub Pages・jsDelivr等)、オンラインか、URLが正しいか確認してください (file:// や http://localhost 形式のURLはブロックされます)';
    }
    if (/unknown settings format/i.test(msg)) {
      return 'モデル形式を認識できません。Cubism 4/5 の .model3.json (またはそれを含むZIP) が指定されているか確認してください';
    }
    if (/is defined in settings, but doesn't exist/i.test(msg)) {
      return '必要なファイルがありません。フォルダ構造を持つモデル (motions/ や expressions/ など) は、一式をZIPに圧縮して読み込んでください (' + msg + ')';
    }
    if (/cannot find this file from uploaded files/i.test(msg)) {
      return 'model3.json が参照するファイルが選択されていません。全ファイルを同時に選択するか、ZIPを使用してください (' + msg + ')';
    }
    if (/settings file not found/i.test(msg)) {
      return 'ZIP内に model3.json が見つかりません';
    }
    return msg;
  }

  let libsPromise = null;
  function loadLibs() {
    if (!libsPromise) {
      libsPromise = (async () => {
        await loadScript(CDN_URLS.pixi);
        if (!window.PIXI) throw new Error('PixiJS (CDN) の読み込みに失敗しました');
        await loadScript(CDN_URLS.core);
        if (!window.Live2DCubismCore) throw new Error('Cubism Core (Live2D公式CDN) の読み込みに失敗しました');
        await loadScript(CDN_URLS.plld);
        if (!window.PIXI.live2d) throw new Error('pixi-live2d-display (CDN) の読み込みに失敗しました');
        // ZIP読み込み用 (pixi-live2d-display ZipLoader の実依存)
        await loadScript(CDN_URLS.jszip);
        if (!window.JSZip) throw new Error('JSZip (CDN) の読み込みに失敗しました');
      })();
      libsPromise.catch(() => {
        libsPromise = null; // 再試行を許可
      });
    }
    return libsPromise;
  }

  /* ==================== 描画ループ (BitmapSkin ブリッジ) ==================== */

  function ensureLoop() {
    loopPaused = false;
    if (loopRunning) return;
    loopRunning = true;
    let last = performance.now();
    const tick = (now) => {
      if (!loopRunning) return;
      requestAnimationFrame(tick);
      const dt = Math.min(100, now - last);
      last = now;
      if (!loopPaused) {
        for (const st of Array.from(states.values())) {
          renderState(st, dt);
        }
      }
    };
    requestAnimationFrame(tick);
  }

  function renderState(st, dt) {
    try {
      // スプライトが削除されていたら状態を掃除
      if (!st.target || typeof st.target.isDisposed === 'function' && st.target.isDisposed()) {
        destroyState(st);
        return;
      }
      if (!st.model || !st.renderer) return;

      // 1. モデル更新 (モーション・まばたき・呼吸・物理演算)。
      //    パラメータの上書き (トラッキング/手動) は _patchUpdate が注入するフック内で行う。
      st.model.update(dt);

      // 2. オフスクリーンcanvasへ描画
      st.renderer.render(st.stage);

      // 3. スプライトのコスチューム (BitmapSkin) へ反映
      //    Scratchのレンダラーは2Dコンテキストを要求するため、WebGLのcanvasは直接渡せない。
      //    一度2DコピーcanvasへdrawImageしてから渡す (WebGL canvasにgetContext('2d')するとnullになり
      //    「can't access property "getImageData", e.getContext(...) is null」エラーになるため)。
      const r = Scratch.renderer;
      if (r && typeof st.skinId === 'number') {
        blitToCopyCanvas(st);
        if (typeof r.updateBitmapSkin === 'function') {
          r.updateBitmapSkin(st.skinId, st.copyCanvas, 1, [st.size / 2, st.size / 2]);
        } else {
          // フォールバック: skinを作り直す
          const old = st.skinId;
          st.skinId = r.createBitmapSkin(st.copyCanvas, 1, [st.size / 2, st.size / 2]);
          if (typeof r.destroySkin === 'function') r.destroySkin(old);
        }
        // コスチューム切替等で奪われた場合に備え、毎フレーム再割当てする
        if (typeof r.updateDrawableSkinId === 'function') {
          r.updateDrawableSkinId(drawableIdOf(st), st.skinId);
        }
        // Scratch側のステージ再描画を要求する (重要):
        // 拡張機能からのBitmapSkin更新はScratchのブロック実行外なので、
        // requestRedrawがないとTurboWarpが再描画せず「読み込んだのに表示されない」
        // または「動かない」ように見える。
        requestStageRedraw();
      }
    } catch (e) {
      // 毎フレームのループ内なので、連続ログを避けるため一度だけ出力
      if (!st._errLogged) {
        st._errLogged = true;
        setLastError('描画ループでエラーが発生しました: ' + (e && e.message));
      }
    }
  }

  // ステージの再描画を要求する (ブロック実行外からの更新を画面に反映させる)
  function requestStageRedraw() {
    try {
      const rt = Scratch.vm && Scratch.vm.runtime;
      if (rt && typeof rt.requestRedraw === 'function') rt.requestRedraw();
    } catch (e) { /* noop */ }
  }

  // RenderedTargetのdrawableIDを取得する。
  // 重要: Scratch-vmのRenderedTargetは drawableID (大文字ID) を持つ。
  // 小文字の drawableId は存在しないため undefined になり、skinが
  // スプライトに割り当てられず「読み込んだのに表示されない」原因になる。
  function drawableIdOf(st) {
    const tgt = st && st.target;
    if (!tgt) return undefined;
    if (typeof tgt.drawableID === 'number') return tgt.drawableID;
    return tgt.drawableId; // 将来の仕様変更に備えたフォールバック
  }

  // WebGL描画結果を2D canvasへ転写する (BitmapSkinに渡す用)。
  // drawImageは通常の環境で正しく動くが、Firefox の一部環境で空になる報告があるため、
  // 最初の数フレームは結果を検証し、空の場合は gl.readPixels 経路へ自動切替する。
  function blitToCopyCanvas(st) {
    if (!st.copyCanvas) {
      st.copyCanvas = document.createElement('canvas');
      st.copyCtx = st.copyCanvas.getContext('2d');
    }
    if (st.copyCanvas.width !== st.size || st.copyCanvas.height !== st.size) {
      st.copyCanvas.width = st.size;
      st.copyCanvas.height = st.size;
    }
    if (st._useReadPixels) {
      blitViaReadPixels(st);
      return;
    }
    const ctx = st.copyCtx;
    ctx.clearRect(0, 0, st.size, st.size);
    ctx.drawImage(st.canvas, 0, 0, st.size, st.size);
    // 検証: 起動直後の5フレームだけ、GL側とコピー側の内容を比較する
    st._blitChecks = (st._blitChecks || 0) + 1;
    if (st._blitChecks <= 5 && !blitIsCorrect(st)) {
      st._useReadPixels = true;
      blitViaReadPixels(st);
    }
  }

  // GLフレームバッファに内容があるのにコピーcanvasが空ならfalse (drawImage失敗)
  function blitIsCorrect(st) {
    try {
      if (!st.renderer || !st.renderer.gl) return true;
      const gl = st.renderer.gl;
      const w = st.size;
      const y0 = Math.floor(st.size / 2) - 4; // 中央8行の帯で比較
      const glBuf = new Uint8Array(w * 8 * 4);
      gl.readPixels(0, y0, w, 8, gl.RGBA, gl.UNSIGNED_BYTE, glBuf);
      let glA = 0;
      for (let i = 3; i < glBuf.length; i += 12) if (glBuf[i] > 0) glA++;
      const d = st.copyCtx.getImageData(0, y0, w, 8).data;
      let cA = 0;
      for (let i = 3; i < d.length; i += 12) if (d[i] > 0) cA++;
      return !(glA > 0 && cA === 0);
    } catch (e) {
      return true; // 検証自体に失敗した場合は既定経路を維持
    }
  }

  // gl.readPixels → ImageData → putImageData による確実な転写 (低速だがフォールバック用)。
  // GLの原点は左下なので行を上下反転し、フレームバッファはpremultiplied alphaで
  // あるため2D canvas用にアンプリマルチプライする。
  function blitViaReadPixels(st) {
    const gl = st.renderer.gl;
    const w = st.size, h = st.size;
    if (!st._pixBuf || st._pixBuf.length !== w * h * 4) st._pixBuf = new Uint8Array(w * h * 4);
    if (!st._imgData || st._imgData.width !== w || st._imgData.height !== h) {
      st._imgData = st.copyCtx.createImageData(w, h);
    }
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, st._pixBuf);
    const d = st._imgData.data;
    const row = w * 4;
    for (let y = 0; y < h; y++) {
      d.set(st._pixBuf.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    }
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3];
      if (a > 0 && a < 255) {
        d[i] = Math.min(255, (d[i] * 255 / a) | 0);
        d[i + 1] = Math.min(255, (d[i + 1] * 255 / a) | 0);
        d[i + 2] = Math.min(255, (d[i + 2] * 255 / a) | 0);
      }
    }
    st.copyCtx.putImageData(st._imgData, 0, 0);
  }

  function destroyState(st) {
    try {
      if (st.skinId !== undefined && typeof Scratch.renderer.destroySkin === 'function') {
        Scratch.renderer.destroySkin(st.skinId);
      }
    } catch (e) { /* noop */ }
    try { if (st.model) st.model.destroy(); } catch (e) { /* noop */ }
    try { if (st.renderer) st.renderer.destroy(true); } catch (e) { /* noop */ }
    if (st.target) states.delete(st.target.id);
    if (activeState === st) activeState = null;
  }

  /* ==================== フェイストラッカー (MediaPipe FaceLandmarker) ==================== */

  class FaceTracker {
    constructor() {
      this.running = false;
      this.smoothnessPct = 60; // なめらかさ 0-100 (既定60: 仕様書 6.5)
      this.latest = null;
      this._stream = null;
      this._video = null;
      this._landmarker = null;
      this._lastVideoTime = -1;
      this._lastSeen = 0;
      this._s = null;      // 平滑化済みの値
      this._lastRaw = null;
    }

    async start() {
      if (this.running) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('この環境ではカメラを利用できません');
      }
      // カメラ許可を要求 (許可されない場合は例外 -> faceToggle でエラー格納)
      this._stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: 'user' },
      });
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.style.display = 'none';
      video.srcObject = this._stream;
      document.body.appendChild(video);
      await video.play();
      this._video = video;

      const vision = await import(CDN_URLS.tasksVision);
      const fileset = await vision.FilesetResolver.forVisionTasks(CDN_URLS.tasksWasm);
      const opts = (delegate) => ({
        baseOptions: { modelAssetPath: CDN_URLS.faceModel, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
      let landmarker;
      try {
        landmarker = await vision.FaceLandmarker.createFromOptions(fileset, opts('GPU'));
      } catch (e) {
        landmarker = await vision.FaceLandmarker.createFromOptions(fileset, opts('CPU'));
      }
      this._landmarker = landmarker;
      this._lastVideoTime = -1;
      this._lastSeen = 0;
      this.running = true;
      this._detectLoop();
    }

    async _detectLoop() {
      // 目標推論頻度 30fps (仕様書 6.5)。負荷に応じて自然に低下しても平滑化で吸収する。
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      while (this.running) {
        await sleep(33);
        const v = this._video;
        if (!v || v.readyState < 2 || !this._landmarker) continue;
        if (v.currentTime === this._lastVideoTime) continue; // 新しいフレームのみ
        this._lastVideoTime = v.currentTime;
        let res = null;
        try {
          res = this._landmarker.detectForVideo(v, performance.now());
        } catch (e) {
          continue;
        }
        this._process(res, performance.now());
      }
    }

    _process(res, now) {
      const DEFAULTS = {
        angleX: 0, angleY: 0, angleZ: 0, bodyX: 0, bodyY: 0,
        eyeL: 1, eyeR: 1, brow: 0, mouthOpen: 0, mouthForm: 0,
      };

      const shapes = res && res.faceBlendshapes && res.faceBlendshapes[0];
      const score = (name) => {
        if (!shapes || !shapes.categories) return 0;
        for (const c of shapes.categories) {
          if (c.categoryName === name) return c.score;
        }
        return 0;
      };
      const lm = res && res.faceLandmarks && res.faceLandmarks[0];
      const mtx = res && res.facialTransformationMatrixes && res.facialTransformationMatrixes[0];

      let raw = null;
      if (lm || mtx || shapes) {
        let ax = 0, ay = 0, az = 0;
        if (mtx && mtx.data) {
          // 4x4 変換行列 (列優先) から回転を抽出し、オイラー角 (度) へ変換
          const d = mtx.data;
          const R2D = 180 / Math.PI;
          const pitch = Math.atan2(d[6], d[10]);
          const yaw = Math.atan2(-d[2], Math.hypot(d[6], d[10]));
          const roll = Math.atan2(d[1], d[0]);
          ax = yaw * R2D;
          ay = pitch * R2D;
          az = roll * R2D;
        }
        let bx = 0, by = 0;
        if (lm && lm.length) {
          // 特徴点の重心 -> 顔の横/縦位置
          let sx = 0, sy = 0;
          for (const p of lm) { sx += p.x; sy += p.y; }
          bx = clamp((sx / lm.length - 0.5) * 2, -1, 1) * BODY_RANGE;
          by = clamp((sy / lm.length - 0.5) * 2, -1, 1) * BODY_RANGE;
        }
        // ブレンドシェイプ -> Cubism 標準パラメータ (仕様書 表5)
        raw = {
          angleX: clamp(ax * TRACK_TUNE.angleX, -HEAD_RANGE, HEAD_RANGE),
          angleY: clamp(ay * TRACK_TUNE.angleY, -HEAD_RANGE, HEAD_RANGE),
          angleZ: clamp(az * TRACK_TUNE.angleZ, -HEAD_RANGE, HEAD_RANGE),
          bodyX: clamp(bx * TRACK_TUNE.bodyX, -BODY_RANGE, BODY_RANGE) * BODY_DAMP,
          bodyY: clamp(by * TRACK_TUNE.bodyY, -BODY_RANGE, BODY_RANGE) * BODY_DAMP,
          eyeL: clamp(1 - score('eyeBlinkLeft'), 0, 1),
          eyeR: clamp(1 - score('eyeBlinkRight'), 0, 1),
          brow: clamp(score('browInnerUp'), 0, 1),
          mouthOpen: clamp(score('jawOpen'), 0, 1),
          mouthForm: clamp(
            (score('mouthSmileLeft') + score('mouthSmileRight')) / 2 - score('mouthPucker'), -1, 1
          ),
        };
        this._lastSeen = now;
      }

      if (!raw) {
        // 顔が見えない場合: 500ms は最後の値を保持し、その後は徐々に初期値へ戻す
        if (now - this._lastSeen < 500 && this._lastRaw) {
          raw = this._lastRaw;
        } else {
          raw = DEFAULTS;
        }
      }
      this._lastRaw = raw;

      // 一次ローパスフィルタ (なめらかさ 0-100 -> alpha 0-0.95)
      const a = clamp(this.smoothnessPct / 100, 0, 0.95);
      const s = this._s || (this._s = Object.assign({}, DEFAULTS));
      for (const k in DEFAULTS) {
        s[k] = s[k] * a + raw[k] * (1 - a);
      }
      this.latest = {
        angle: { x: s.angleX, y: s.angleY, z: s.angleZ },
        body: { x: s.bodyX, y: s.bodyY },
        eyeL: s.eyeL,
        eyeR: s.eyeR,
        brow: s.brow,
        mouthOpen: s.mouthOpen,
        mouthForm: s.mouthForm,
      };
    }

    stop() {
      this.running = false;
      try { if (this._stream) this._stream.getTracks().forEach((tr) => tr.stop()); } catch (e) { /* noop */ }
      try { if (this._video) this._video.remove(); } catch (e) { /* noop */ }
      try { if (this._landmarker && this._landmarker.close) this._landmarker.close(); } catch (e) { /* noop */ }
      this._stream = null;
      this._video = null;
      this._landmarker = null;
      this.latest = null;
      this._s = null;
      this._lastRaw = null;
    }
  }

  const faceTracker = new FaceTracker();

  /* ==================== 拡張機能本体 ==================== */

  class Live2DExtension {
    constructor() {
      this.sensitivity = 100; // フェイストラッキング感度 0-200 (既定100)
      faceTracker.smoothnessPct = 60;
      // 緑旗停止で描画ループを停止し、開始で再開する (仕様書 4.2)
      try {
        Scratch.vm.runtime.on('PROJECT_STOP_ALL', () => { loopPaused = true; });
        Scratch.vm.runtime.on('PROJECT_START', () => { ensureLoop(); });
      } catch (e) { /* noop */ }
    }

    /* ---------- 内部ヘルパー ---------- */

    _state(target) {
      if (!target) return null;
      const st = states.get(target.id);
      if (!st) warnNoModel('(ブロック)');
      return st || null;
    }

    // メニューは「全てのスプライトで読み込まれているモデル」の項目を統合して表示する。
    // メニューは拡張機能全体で共通のため、スプライト別の出し分けは不可能。
    // 最後に読み込んだモデルだけを表示すると、複数のモデルを読み込んだ場合に
    // 「他のスプライトのモデルの項目」が表示され、実行時に「存在しません」エラーになる。
    //
    // ★重要: 動的メニューの items は「関数そのもの」ではなく「メソッド名の文字列」で
    //   参照する (TurboWarp公式仕様)。関数を直接渡すと scratch-vm がそれを処理せず、
    //   scratch-blocks が選択肢を [text, value] のペア配列として解釈するため、
    //   文字列 "Idle" が [0]="I" / [1]="d" と解釈され、ドロップダウンに
    //   「先頭1文字」だけが表示されるバグになる (v1.2.1までの不具合)。
    //
    // 選択肢は { text, value } のペア形式で返す (実機で正常動作が確認済みの形式)。
    // text/value は同一の値にする (ブロックに保存されるのは value)。
    _collectAllMenus(getter, fallbackEmpty, fallbackNoModel) {
      const out = [];
      const pushAll = (st) => {
        if (!st) return;
        for (const item of getter(st)) {
          const id = String(item);
          if (out.every((o) => o.value !== id)) out.push({ text: id, value: id });
        }
      };
      for (const st of states.values()) pushAll(st);
      pushAll(activeState);
      if (out.length) return out;
      const anyModel = states.size > 0 || !!activeState;
      const label = anyModel ? fallbackEmpty : fallbackNoModel;
      return [{ text: label, value: label }];
    }

    // 注意: これら3つのメソッドは menus.items から「メソッド名の文字列」で参照される。
    // 名前を変える場合は getInfo() 側の文字列も必ず同時に変えること。
    menuMotionGroups() {
      return this._collectAllMenus((st) => st.motionGroups || [],
        t('(モーショングループなし)', '(no motion groups)'),
        t('(モデル未読み込み)', '(no model loaded)'));
    }

    menuExpressions() {
      return this._collectAllMenus((st) => st.expressions || [],
        t('(表情なし)', '(no expressions)'),
        t('(モデル未読み込み)', '(no model loaded)'));
    }

    menuParams() {
      return this._collectAllMenus((st) => st.paramIds || [],
        t('(パラメータなし)', '(no parameters)'),
        t('(モデル未読み込み)', '(no model loaded)'));
    }

    _hasPlaceholder(v) {
      const s = String(v || '');
      if (!s) return true;
      // 動的メニューのプレースホルダ (選択肢として見えた場合は実行させない)
      const placeholders = [
        '(モデル未読み込み)', '(no model loaded)',
        '(モーショングループなし)', '(no motion groups)',
        '(表情なし)', '(no expressions)',
        '(パラメータなし)', '(no parameters)',
      ];
      for (let i = 0; i < placeholders.length; i++) {
        if (s.indexOf(placeholders[i]) !== -1) return true;
      }
      return false;
    }

    _buildParams(st) {
      // モデルが定義する全パラメータのIDと値域を収集 (仕様書 6.4)
      // 注意: pixi-live2d-display 0.4.0 同梱の CubismModel ラッパには
      // getParameterId(index) が存在しない (Core 5.1 では特にエラーになる)。
      // 生の Core モデル (getModel().parameters) の配列を直接参照する。
      // これは Cubism 4 / 5 どちらの Core でも共通の構造。
      const core = st.model.internalModel.coreModel;
      const params = {};
      const ids = [];
      let raw = null;
      try { raw = typeof core.getModel === 'function' ? core.getModel() : core; } catch (e) { raw = null; }
      const p = raw && raw.parameters;
      if (p && p.ids && p.ids.length) {
        for (let i = 0; i < p.ids.length; i++) {
          const id = String(p.ids[i]);
          params[id] = {
            min: p.minimumValues ? p.minimumValues[i] : core.getParameterMinimumValue(i),
            max: p.maximumValues ? p.maximumValues[i] : core.getParameterMaximumValue(i),
            def: p.defaultValues ? p.defaultValues[i] : core.getParameterDefaultValue(i),
          };
          ids.push(id);
        }
      } else {
        // フォールバック: ラッパのメソッド経由 (将来ラッパ側にIDs取得が追加された場合)
        const count = typeof core.getParameterCount === 'function' ? core.getParameterCount() : 0;
        const idArr = typeof core.getParameterIds === 'function' ? (core.getParameterIds() || []) : [];
        for (let i = 0; i < count; i++) {
          const id = idArr[i] != null ? String(idArr[i]) : 'Param#' + i;
          params[id] = {
            min: core.getParameterMinimumValue(i),
            max: core.getParameterMaximumValue(i),
            def: core.getParameterDefaultValue(i),
          };
          ids.push(id);
        }
      }
      st.params = params;
      st.paramIds = ids;
    }

    _setupRenderer(st, size) {
      const PIXI = window.PIXI;
      const canvas = document.createElement('canvas');
      const renderer = new PIXI.Renderer({
        view: canvas,
        width: size,
        height: size,
        backgroundAlpha: 0,
        antialias: true,
        autoDensity: false,
        resolution: 1,
        // render直後に2D canvasへdrawImageするため、フレームバッファを保持させる
        preserveDrawingBuffer: true,
      });
      // WebGLコンテキストロストの監視。
      // preventDefault()すると復元可能になり、PixiJSが自動で復旧する (テクスチャ再アップロード含む)。
      // 「WebGL context was lost.」というコンソール警告はFirefoxがPixiJS内部の
      // 一時コンテキスト破棄に対して出す既知の無害なもの (pixijs issue #6494)。
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        st._contextLost = true;
        console.warn('[Live2D] 描画用のWebGLコンテキストが失われました。自動復旧を試みます…');
      });
      canvas.addEventListener('webglcontextrestored', () => {
        st._contextLost = false;
        console.info('[Live2D] WebGLコンテキストが復旧しました。');
      });
      const stage = new PIXI.Container();
      st.renderer = renderer;
      st.stage = stage;
      st.canvas = canvas;
      st.size = size;

      // モデルの自然サイズを求め、canvasに収まるようスケール調整 (仕様書 4.4)
      let natW = 0, natH = 0;
      try {
        natW = st.model.internalModel.width;
        natH = st.model.internalModel.height;
      } catch (e) { /* noop */ }
      if (!(natW > 0 && natH > 0)) {
        const b = st.model.getLocalBounds();
        natW = b.width;
        natH = b.height;
      }
      st.naturalW = Math.max(1, natW);
      st.naturalH = Math.max(1, natH);

      st.model.anchor.set(0.5, 0.5);
      st.stage.addChild(st.model);
      this._fitModel(st);
    }

    _fitModel(st) {
      const pad = 0.92;
      const scale = Math.min(st.size * pad / st.naturalW, st.size * pad / st.naturalH);
      st.model.scale.set(scale, scale);
      st.model.position.set(st.size / 2, st.size / 2);
    }

    _attachSkin(st) {
      const r = Scratch.renderer;
      if (!r) throw new Error('レンダラーにアクセスできません');
      // WebGL canvasはそのまま渡せないため、2Dコピーcanvas経由で登録する
      try { st.renderer.render(st.stage); } catch (e) { /* noop */ }
      blitToCopyCanvas(st);
      st.skinId = r.createBitmapSkin(st.copyCanvas, 1, [st.size / 2, st.size / 2]);
      if (typeof r.updateDrawableSkinId === 'function') {
        r.updateDrawableSkinId(drawableIdOf(st), st.skinId);
      }
      requestStageRedraw();
    }

    _autofit(st, target) {
      // モデルの表示高さがステージ高さに収まるよう、スプライトの大きさと位置を設定 (仕様書 6.2)
      try {
        const drawnH = Math.max(1, st.naturalH * st.model.scale.y); // canvas上での描画高さ (px)
        const percent = clamp((STAGE_HEIGHT / drawnH) * 100, 5, 500);
        target.setSize(percent);
        target.setXY(0, 0);
      } catch (e) {
        setLastError('自動調整に失敗しました: ' + (e && e.message));
      }
    }

    _patchUpdate(st) {
      // パラメータ合成の優先度: 手動指定値 > フェイストラッキング値 > モーション出力 (仕様書 6.4)
      // - motionManager.update の後 : 物理演算がトラッキング値を参照できる
      // - coreModel.update の直前    : まばたき・呼吸などの上書きに勝つ
      const im = st.model.internalModel;
      const core = im.coreModel;
      const apply = () => this._applyOverrides(st, core);

      const mm = im.motionManager;
      if (mm && typeof mm.update === 'function') {
        const origMM = mm.update.bind(mm);
        mm.update = (m, now) => {
          const r = origMM(m, now);
          try { apply(); } catch (e) { /* noop */ }
          return r;
        };
      }
      const origCore = core.update.bind(core);
      core.update = () => {
        try { apply(); } catch (e) { /* noop */ }
        origCore();
      };

      // アイドルモーション ON/OFF (仕様書 6.3)
      if (mm && typeof mm.startRandomMotion === 'function') {
        const origStart = mm.startRandomMotion.bind(mm);
        mm.startRandomMotion = (group, priority) => {
          if (priority === 1 && !st.idleEnabled) return Promise.resolve(false);
          return origStart(group, priority);
        };
      }
    }

    _applyOverrides(st, core) {
      // 1) フェイストラッキング値
      if (faceTracker.running && faceTracker.latest) {
        const tr = faceTracker.latest;
        const g = this.sensitivity / 100;
        const set = (id, v) => {
          const p = st.params[id];
          if (p) core.setParameterValueById(id, clamp(v, p.min, p.max));
        };
        set('ParamAngleX', tr.angle.x * g);
        set('ParamAngleY', tr.angle.y * g);
        set('ParamAngleZ', tr.angle.z * g);
        set('ParamBodyAngleX', tr.body.x * g);
        set('ParamBodyAngleY', tr.body.y * g);
        set('ParamEyeLOpen', tr.eyeL);
        set('ParamEyeROpen', tr.eyeR);
        set('ParamBrowLY', tr.brow * g);
        set('ParamBrowRY', tr.brow * g);
        set('ParamMouthOpenY', tr.mouthOpen);
        set('ParamMouthForm', tr.mouthForm * g);
      }
      // 2) 手動指定値 (最優先)
      for (const [id, v] of st.manual) {
        const p = st.params[id];
        if (p) core.setParameterValueById(id, clamp(v, p.min, p.max));
      }
    }

    _collectMenus(st) {
      const settings = st.model.internalModel.settings;
      st.motionGroups = [];
      try {
        if (settings.motions) st.motionGroups = Object.keys(settings.motions);
      } catch (e) { /* noop */ }
      st.expressions = [];
      try {
        if (Array.isArray(settings.expressions)) {
          st.expressions = settings.expressions.map((e) => e.Name).filter(Boolean);
        }
      } catch (e) { /* noop */ }
    }

    _createModel(source) {
      const Live2D = window.PIXI.live2d;
      const opts = { autoInteract: false };
      // 文字列URL / File配列 ([ZIPファイル] または [model3.json+一式]) を渡す。
      // ※ File は必ず配列として渡すこと (plld 0.4.0 の仕様。単体のFileは「Unknown settings format」になる)
      return Live2D.Live2DModel.from(source, opts);
    }

    async _loadFromSource(source, util, label) {
      try {
        await loadLibs();
        installZipAdapter();
        const model = await this._createModel(source);
        model.autoUpdate = false; // 描画ループで手動更新する (仕様書 4.2)

        const target = util.target;
        const old = states.get(target.id);
        if (old) destroyState(old); // 再読み込み時は旧モデルを破棄

        const st = {
          target,
          model,
          manual: new Map(),
          idleEnabled: true,      // アイドルモーション自動再生は既定で有効 (仕様書 6.3)
          motionEndTime: 0,
          motionGroups: [],
          expressions: [],
          paramIds: [],
          params: {},
          size: DEFAULT_QUALITY,
        };
        this._setupRenderer(st, DEFAULT_QUALITY);
        this._collectMenus(st);
        this._buildParams(st);
        this._patchUpdate(st);
        this._attachSkin(st);

        states.set(target.id, st);
        activeState = st;

        // スプライトの大きさを自動調整 (仕様書 4.4 / 6.2)
        this._autofit(st, target);

        // ハットブロック「モデルを読み込んだとき」を発火 (1回のみ)
        this._justLoaded = true;
        setTimeout(() => { this._justLoaded = false; }, 80);
        try { Scratch.vm.runtime.startHats('live2d_whenLoaded'); } catch (e) { /* noop */ }

        ensureLoop();
        console.info('[Live2D] モデルを読み込みました: ' + label);
      } catch (e) {
        setLastError('モデルの読み込みに失敗しました (' + label + '): ' + friendlyError(e));
      }
    }

    _pickFiles() {
      // iOS/iPadOS Safari では、Scratchのブロック実行 (requestAnimationFrame経由) から
      // プログラム的に input.click() を呼んでも「ユーザー操作」とみなされず、
      // ファイルピッカーが開かないことがある。
      // そのため画面上に選択ダイアログ (オーバーレイ) を表示し、<label> の中に
      // <input type=file> を配置する。label を直接タップすればネイティブの
      // ファイル選択が確実に開く (iOS/iPadOS/PC すべてで共通動作)。
      return new Promise((resolve) => {
        let done = false;
        const finish = (result) => {
          if (done) return;
          done = true;
          try { overlay.remove(); } catch (e) { /* noop */ }
          resolve(result);
        };

        const overlay = document.createElement('div');
        overlay.style.cssText =
          'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;' +
          'background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;';
        const card = document.createElement('div');
        card.style.cssText =
          'background:#ffffff;color:#222222;border-radius:12px;padding:20px 24px;' +
          'text-align:center;font-family:sans-serif;box-shadow:0 4px 16px rgba(0,0,0,0.3);' +
          'max-width:320px;-webkit-user-select:none;user-select:none;';
        const title = document.createElement('div');
        title.textContent = t('モデルファイルを選択', 'Select a model file');
        title.style.cssText = 'font-size:14px;margin-bottom:14px;color:#444444;';
        const label = document.createElement('label');
        label.style.cssText =
          'display:block;background:#4C97FF;color:#ffffff;border-radius:8px;' +
          'padding:14px 24px;font-size:16px;font-weight:bold;cursor:pointer;' +
          '-webkit-tap-highlight-color:transparent;';
        label.textContent = t('ファイルを選ぶ', 'Choose file');
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true; // ZIP単体にも、モデル一式のまとめ選択にも対応
        // acceptによる拡張子フィルタは付けない (iPadOSでZIPが選択できなくなるのを防ぐため)
        input.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;';
        label.appendChild(input);
        const hint = document.createElement('div');
        hint.textContent = t('ZIPファイルまたは model3.json を含むファイル一式', '.zip archive or a set of files including model3.json');
        hint.style.cssText = 'font-size:11px;margin-top:10px;color:#888888;';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = t('キャンセル', 'Cancel');
        cancel.style.cssText =
          'display:block;margin:12px auto 0;background:none;border:none;color:#666666;' +
          'font-size:14px;text-decoration:underline;cursor:pointer;padding:4px 8px;';
        cancel.addEventListener('click', () => finish(null));
        // 背景タップでも取り消しとする (labelタップ・カード内タップには反応しない)
        overlay.addEventListener('pointerdown', (e) => {
          if (e.target === overlay) finish(null);
        });
        input.addEventListener('change', () => {
          finish(input.files && input.files.length ? Array.from(input.files) : null);
        });
        card.appendChild(title);
        card.appendChild(label);
        card.appendChild(hint);
        card.appendChild(cancel);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
      });
    }

    async _isZipFile(f) {
      if (/\.zip$/i.test(f.name)) return true;
      // 拡張子が無くても中身がZIP (先頭2バイト = 'PK') なら読み込めるようにする
      try {
        const head = new Uint8Array(await f.slice(0, 2).arrayBuffer());
        return head[0] === 0x50 && head[1] === 0x4b;
      } catch (e) {
        return false;
      }
    }

    async _assignRelativePaths(files, settingsFile) {
      // 複数ファイル選択時は webkitRelativePath が空のため、model3.json の参照パスを
      // ファイル名 (basename) で照合して割り当てる。フラット配置のモデル向け。
      try {
        const json = JSON.parse(await settingsFile.text());
        const refs = new Set();
        const baseName = (p) => String(p).split('/').pop();
        const walk = (o) => {
          if (typeof o === 'string') {
            if (/\.(moc3|moc|png|jpe?g|json|wav|mp3)$/i.test(o)) refs.add(o);
          } else if (o && typeof o === 'object') {
            for (const k in o) walk(o[k]);
          }
        };
        walk(json);
        const refByBase = new Map();
        for (const r of refs) {
          if (!refByBase.has(baseName(r))) refByBase.set(baseName(r), r);
        }
        const setPath = (f, v) => {
          try {
            Object.defineProperty(f, 'webkitRelativePath', { value: v, configurable: true });
          } catch (e) { /* noop */ }
        };
        setPath(settingsFile, settingsFile.name);
        for (const f of files) {
          if (f === settingsFile) continue;
          const ref = refByBase.get(f.name);
          setPath(f, ref || f.name);
        }
      } catch (e) {
        // 解析に失敗した場合はそのまま FileLoader に任せる
      }
    }

    /* ---------- ブロック実装: モデル読み込み・表示 ---------- */

    async loadUrl(args, util) {
      const url = String(args.URL || '').trim();
      if (!url) {
        setLastError(t('モデルURLが空です。', 'Model URL is empty.'));
        return;
      }
      // 事前チェック: 「Network error」だけでは原因が分からないため、HTTPステータスを確認する。
      // 404/410 のみ確定エラーとして扱い、それ以外 (HEAD非対応の405等) は読み込みに進む。
      try {
        const resp = await fetch(url, { method: 'HEAD', mode: 'cors' });
        if (!resp.ok && (resp.status === 404 || resp.status === 410)) {
          setLastError('URLが見つかりません (HTTP ' + resp.status + ')。URLが正しいか確認してください: ' + url);
          return;
        }
      } catch (e) {
        // CORS等でHEADが失敗しても、本読み込みで成功する場合があるため続行する
      }
      await this._loadFromSource(url, util, url);
    }

    async loadFile(args, util) {
      const files = await this._pickFiles();
      if (!files || !files.length) {
        setLastError(t('ファイルが選択されませんでした。', 'No file was selected.'));
        return;
      }
      let source, label;
      if (files.length === 1) {
        const f = files[0];
        if (/model3\.json$/i.test(f.name)) {
          setLastError(
            'model3.json 単体では読み込めません。モデル一式をZIPに圧縮して選択してください ' +
            '(iPad/iPhoneでは「ファイル」Appでフォルダを長押し→圧縮 でZIPを作成できます)。'
          );
          return;
        }
        if (!(await this._isZipFile(f))) {
          setLastError('ZIPファイル (.zip) を選択してください。選択されたファイル: ' + f.name);
          return;
        }
        // 拡張子が .zip でないZIPは、名前を付け直して読み込ませる
        source = /\.zip$/i.test(f.name)
          ? [f]
          : [new File([f], 'model.zip', { type: 'application/zip' })];
        label = f.name;
      } else {
        // 複数選択: model3.json + 参照ファイル一式 (フラット配置のモデル向け)
        const settingsFile = files.find((f) => /model3\.json$/i.test(f.name));
        if (!settingsFile) {
          setLastError(
            '選択されたファイルの中に model3.json がありません。ZIPファイルを選ぶか、model3.json を含む一式をまとめて選択してください。'
          );
          return;
        }
        if (!files.some((f) => f.webkitRelativePath)) {
          await this._assignRelativePaths(files, settingsFile);
        }
        source = files;
        label = settingsFile.name + ' ほか' + (files.length - 1) + 'ファイル';
      }
      await this._loadFromSource(source, util, label);
    }

    autofit(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      this._autofit(st, util.target);
    }

    isLoaded(args, util) {
      const st = states.get(util.target.id);
      return !!(st && st.model);
    }

    whenLoaded() {
      // エッジが立ち上がった瞬間のみ true を返す (startHats と併用)
      return !!this._justLoaded;
    }

    lastError() {
      return lastError;
    }

    /* ---------- ブロック実装: モーション・表情 ---------- */

    async startMotion(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const group = String(args.GROUP || '');
      if (this._hasPlaceholder(group)) return warnNoModel('startMotion');
      const priority = clamp(Math.round(Number(args.PRIORITY) || 2), 1, 3);
      const settings = st.model.internalModel.settings;
      const defs = settings.motions && settings.motions[group];
      if (!defs || !defs.length) {
        const available = Object.keys(settings.motions || {});
        const hint = available.length
          ? t('利用可能なグループ: ', 'Available groups: ') + available.join(', ')
          : t('このモデルにはモーションが定義されていません。', 'This model defines no motions.');
        setLastError(t('モーショングループ「' + group + '」がこのスプライトのモデルに存在しません。' + hint + '複数のモデルを読み込んでいる場合、メニューには他のスプライトのモデルの項目も表示されるため、ブロックを実行するスプライトを確認してください。',
          'Motion group "' + group + '" does not exist in this sprite\'s model. ' + hint + ' When multiple models are loaded, the menu may show items from other sprites\' models.'));
        return;
      }
      // 同一グループ内のモーションはランダム選択 (仕様書 6.3)
      const index = Math.floor(Math.random() * defs.length);
      const def = defs[index];
      const duration = def && def.Meta && typeof def.Meta.Duration === 'number' ? def.Meta.Duration : 3;
      try {
        const ok = await st.model.motion(group, index, priority);
        if (ok) st.motionEndTime = Date.now() + duration * 1000;
      } catch (e) {
        setLastError('モーション「' + group + '」の開始に失敗しました: ' + (e && e.message));
      }
    }

    async waitMotion(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const end = st.motionEndTime;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      while (st.model && Date.now() < end) {
        await sleep(16);
      }
    }

    stopMotion(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const mm = st.model.internalModel.motionManager;
      if (mm && typeof mm.stopAllMotions === 'function') {
        mm.stopAllMotions();
      }
      st.motionEndTime = 0;
    }

    setIdle(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      st.idleEnabled = String(args.ONOFF) !== 'off';
    }

    async setExpression(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const name = String(args.NAME || '');
      if (this._hasPlaceholder(name)) return warnNoModel('setExpression');
      try {
        await st.model.expression(name);
      } catch (e) {
        setLastError('表情「' + name + '」の設定に失敗しました: ' + (e && e.message));
      }
    }

    resetExpression(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      try {
        const em = st.model.internalModel.motionManager.expressionManager;
        if (em && typeof em.resetExpression === 'function') em.resetExpression();
      } catch (e) { /* noop */ }
    }

    /* ---------- ブロック実装: パラメータ・品質 ---------- */

    setParam(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const id = String(args.ID || '');
      if (this._hasPlaceholder(id)) return warnNoModel('setParam');
      st.manual.set(id, Number(args.VALUE) || 0);
    }

    changeParam(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const id = String(args.ID || '');
      if (this._hasPlaceholder(id)) return warnNoModel('changeParam');
      let current = 0;
      try {
        current = st.model.internalModel.coreModel.getParameterValueById(id) || 0;
      } catch (e) { /* noop */ }
      st.manual.set(id, current + (Number(args.VALUE) || 0));
    }

    getParam(args, util) {
      const st = this._state(util.target);
      if (!st) return 0;
      const id = String(args.ID || '');
      if (this._hasPlaceholder(id)) return 0;
      try {
        return Number(st.model.internalModel.coreModel.getParameterValueById(id)) || 0;
      } catch (e) {
        return 0;
      }
    }

    resetParams(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      st.manual.clear();
      try {
        const core = st.model.internalModel.coreModel;
        for (const id in st.params) {
          core.setParameterValueById(id, st.params[id].def);
        }
      } catch (e) { /* noop */ }
      this.resetExpression(args, util);
    }

    setQuality(args, util) {
      const st = this._state(util.target);
      if (!st) return;
      const n = Number(args.QUALITY) || DEFAULT_QUALITY;
      if (QUALITY_OPTIONS.indexOf(n) === -1) n = DEFAULT_QUALITY;
      if (n === st.size) return;
      const ratio = n / st.size;
      st.size = n;
      st.renderer.resize(n, n);
      st.model.scale.set(st.model.scale.x * ratio, st.model.scale.y * ratio);
      st.model.position.set(n / 2, n / 2);
      // skinを作り直して割り当て直す
      const r = Scratch.renderer;
      try {
        if (typeof r.destroySkin === 'function') r.destroySkin(st.skinId);
      } catch (e) { /* noop */ }
      try { st.renderer.render(st.stage); } catch (e) { /* noop */ }
      blitToCopyCanvas(st);
      st.skinId = r.createBitmapSkin(st.copyCanvas, 1, [n / 2, n / 2]);
      if (typeof r.updateDrawableSkinId === 'function') {
        r.updateDrawableSkinId(drawableIdOf(st), st.skinId);
      }
      this._autofit(st, st.target);
    }

    /* ---------- ブロック実装: フェイストラッキング ---------- */

    async faceToggle(args) {
      const mode = String(args.MODE);
      if (mode === 'stop') {
        faceTracker.stop();
        return;
      }
      if (faceTracker.running) return;
      try {
        await faceTracker.start();
      } catch (e) {
        setLastError(
          t('フェイストラッキングを開始できませんでした (カメラ許可を確認してください): ',
            'Could not start face tracking (check camera permission): ') + (e && e.message)
        );
      }
    }

    faceSensitivity(args) {
      this.sensitivity = clamp(Number(args.V) || 0, 0, 200);
    }

    faceSmoothness(args) {
      faceTracker.smoothnessPct = clamp(Number(args.V) || 0, 0, 100);
    }

    faceActive() {
      return faceTracker.running;
    }

    mouthOpen() {
      if (faceTracker.running && faceTracker.latest) {
        return Math.round(clamp(faceTracker.latest.mouthOpen, 0, 1) * 100);
      }
      const st = activeState;
      if (!st) return 0;
      try {
        const v = st.model.internalModel.coreModel.getParameterValueById('ParamMouthOpenY');
        return Math.round(clamp(Number(v) || 0, 0, 1) * 100);
      } catch (e) {
        return 0;
      }
    }

    /* ---------- ブロック定義 (仕様書 第7章 表6-9) ---------- */

    getInfo() {
      return {
        id: 'live2d',
        name: 'Live2D',
        version: EXT_VERSION,
        color1: '#9B59D0',
        color2: '#8A4BB8',
        color3: '#773C9E',
        blocks: [
          /* ---- 表6: モデル読み込み・表示 ---- */
          {
            opcode: 'loadUrl',
            blockType: Scratch.BlockType.COMMAND,
            text: t('[URL] からモデルを読み込む', 'load model from [URL]'),
            arguments: {
              URL: { type: Scratch.ArgumentType.STRING, defaultValue: SAMPLE_MODEL_URL },
            },
          },
          {
            opcode: 'loadFile',
            blockType: Scratch.BlockType.COMMAND,
            text: t('ファイルからモデルを読み込む', 'load model from file'),
          },
          {
            opcode: 'autofit',
            blockType: Scratch.BlockType.COMMAND,
            text: t('モデルの大きさを自動調整する', 'auto-fit model size'),
          },
          {
            opcode: 'isLoaded',
            blockType: Scratch.BlockType.BOOLEAN,
            text: t('モデルを読み込んでいる？', 'model loaded?'),
          },
          {
            opcode: 'whenLoaded',
            blockType: Scratch.BlockType.HAT,
            text: t('モデルを読み込んだとき', 'when model is loaded'),
          },
          {
            opcode: 'lastError',
            blockType: Scratch.BlockType.REPORTER,
            text: t('最後に発生したエラー', 'last error'),
          },

          /* ---- 表7: モーション・表情 ---- */
          {
            opcode: 'startMotion',
            blockType: Scratch.BlockType.COMMAND,
            text: t('[GROUP] のモーションを [PRIORITY] で開始する', 'start motion in [GROUP] with priority [PRIORITY]'),
            arguments: {
              GROUP: { type: Scratch.ArgumentType.STRING, menu: 'GROUP' },
              PRIORITY: { type: Scratch.ArgumentType.NUMBER, defaultValue: 2 },
            },
          },
          {
            opcode: 'waitMotion',
            blockType: Scratch.BlockType.COMMAND,
            text: t('[GROUP] のモーションが終わるまで待つ', 'wait until [GROUP] motion finishes'),
            arguments: {
              GROUP: { type: Scratch.ArgumentType.STRING, menu: 'GROUP' },
            },
          },
          {
            opcode: 'stopMotion',
            blockType: Scratch.BlockType.COMMAND,
            text: t('モーションを止める', 'stop motion'),
          },
          {
            opcode: 'setIdle',
            blockType: Scratch.BlockType.COMMAND,
            text: t('アイドルモーションを [ONOFF] にする', 'turn idle motion [ONOFF]'),
            arguments: {
              ONOFF: { type: Scratch.ArgumentType.STRING, menu: 'ONOFF', defaultValue: 'on' },
            },
          },
          {
            opcode: 'setExpression',
            blockType: Scratch.BlockType.COMMAND,
            text: t('表情 [NAME] を設定する', 'set expression [NAME]'),
            arguments: {
              NAME: { type: Scratch.ArgumentType.STRING, menu: 'EXPRESSION' },
            },
          },
          {
            opcode: 'resetExpression',
            blockType: Scratch.BlockType.COMMAND,
            text: t('表情をリセットする', 'reset expression'),
          },

          /* ---- 表8: パラメータ・品質 ---- */
          {
            opcode: 'setParam',
            blockType: Scratch.BlockType.COMMAND,
            text: t('パラメータ [ID] を [VALUE] にする', 'set parameter [ID] to [VALUE]'),
            arguments: {
              ID: { type: Scratch.ArgumentType.STRING, menu: 'PARAM' },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
            },
          },
          {
            opcode: 'changeParam',
            blockType: Scratch.BlockType.COMMAND,
            text: t('パラメータ [ID] を [VALUE] ずつ変える', 'change parameter [ID] by [VALUE]'),
            arguments: {
              ID: { type: Scratch.ArgumentType.STRING, menu: 'PARAM' },
              VALUE: { type: Scratch.ArgumentType.NUMBER, defaultValue: 10 },
            },
          },
          {
            opcode: 'getParam',
            blockType: Scratch.BlockType.REPORTER,
            text: t('パラメータ [ID]', 'parameter [ID]'),
            arguments: {
              ID: { type: Scratch.ArgumentType.STRING, menu: 'PARAM' },
            },
          },
          {
            opcode: 'resetParams',
            blockType: Scratch.BlockType.COMMAND,
            text: t('すべてのパラメータを初期値に戻す', 'reset all parameters to default'),
          },
          {
            opcode: 'setQuality',
            blockType: Scratch.BlockType.COMMAND,
            text: t('描画品質を [Q] にする', 'set render quality to [Q]'),
            arguments: {
              Q: { type: Scratch.ArgumentType.STRING, menu: 'QUALITY', defaultValue: '512' },
            },
          },

          /* ---- 表9: フェイストラッキング ---- */
          {
            opcode: 'faceToggle',
            blockType: Scratch.BlockType.COMMAND,
            text: t('フェイストラッキングを [MODE] する', 'face tracking [MODE]'),
            arguments: {
              MODE: { type: Scratch.ArgumentType.STRING, menu: 'FACE_MODE', defaultValue: 'start' },
            },
          },
          {
            opcode: 'faceSensitivity',
            blockType: Scratch.BlockType.COMMAND,
            text: t('フェイストラッキングの感度を [V] ％にする', 'set face tracking sensitivity to [V] %'),
            arguments: {
              V: { type: Scratch.ArgumentType.NUMBER, defaultValue: 100 },
            },
          },
          {
            opcode: 'faceSmoothness',
            blockType: Scratch.BlockType.COMMAND,
            text: t('フェイストラッキングのなめらかさを [V] ％にする', 'set face tracking smoothness to [V] %'),
            arguments: {
              V: { type: Scratch.ArgumentType.NUMBER, defaultValue: 60 },
            },
          },
          {
            opcode: 'faceActive',
            blockType: Scratch.BlockType.BOOLEAN,
            text: t('フェイストラッキング中？', 'face tracking active?'),
          },
          {
            opcode: 'mouthOpen',
            blockType: Scratch.BlockType.REPORTER,
            text: t('口の開き具合', 'mouth openness'),
          },
        ],
        // 動的メニュー (GROUP / EXPRESSION / PARAM) は「メソッド名の文字列」で参照する。
        // 関数を直接渡すと scratch-blocks が選択肢を1文字ずつ解釈する不具合になる
        // (v1.2.2 で修正。詳細は menuMotionGroups() のコメントを参照)。
        menus: {
          GROUP: { items: 'menuMotionGroups' },
          EXPRESSION: { items: 'menuExpressions' },
          PARAM: { items: 'menuParams' },
          ONOFF: {
            acceptReporters: true,
            items: [
              { text: 'ON', value: 'on' },
              { text: 'OFF', value: 'off' },
            ],
          },
          QUALITY: {
            items: [
              { text: '256', value: '256' },
              { text: '512', value: '512' },
              { text: '768', value: '768' },
              { text: '1024', value: '1024' },
            ],
          },
          FACE_MODE: {
            acceptReporters: true,
            items: [
              { text: t('開始', 'start'), value: 'start' },
              { text: t('停止', 'stop'), value: 'stop' },
            ],
          },
        },
      };
    }
  }

  Scratch.extensions.register(new Live2DExtension());
})(Scratch); 
