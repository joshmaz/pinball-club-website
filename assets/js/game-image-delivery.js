/* Stored derivatives work on Supabase Free; originals remain the source of truth. */
(function (root) {
  const widths = [320, 640, 1200];
  function variants(image) {
    const rows = image && (image.variants || (image.metadata && image.metadata.deliveryVariants));
    return (Array.isArray(rows) ? rows : []).filter(v => v && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/)/.test(v.url) && Number.isInteger(v.width) && v.width > 0)
      .sort((a, b) => a.width - b.width).filter((v, i, a) => !i || v.width !== a[i - 1].width);
  }
  function applyForWidth(img, image, width, sizes) {
    const rows = variants(image);
    const cssWidth = Math.max(1, Math.ceil(Number(width) || 600));
    const target = cssWidth * Math.max(1, Number(root.devicePixelRatio) || 1);
    const chosen = rows.find(v => v.width >= target) || rows[rows.length - 1];
    if (rows.length) {
      // Publish responsive hints before src so the fallback cannot race a larger download.
      const hint = sizes || `${cssWidth}px`;
      const candidates = rows.map(v => `${v.url} ${v.width}w`).join(', ');
      if (img.sizes !== hint) img.sizes = hint;
      if (img.srcset !== candidates) img.srcset = candidates;
    } else {
      img.removeAttribute('srcset'); img.removeAttribute('sizes');
    }
    const src = chosen ? chosen.url : image.url || image.displayUrl || image.locationValue || '';
    if (img.src !== src) img.src = src;
  }
  function apply(img, image, detail) {
    const viewport = Number(root.innerWidth) || 1000;
    const slot = detail ? Math.min(600, viewport - 64) : viewport <= 650 ? viewport - 64 : viewport <= 1000 ? viewport * .45 : 360;
    applyForWidth(img, image, slot, detail ? '(max-width: 700px) calc(100vw - 64px), 600px' : '(max-width: 650px) calc(100vw - 64px), (max-width: 1000px) 45vw, 360px');
  }
  function createBackglassThumbnail(game, live) {
    const art = root.document.createElement(game.id ? 'a' : 'span');
    art.className = 'game-backglass-thumbnail';
    if (game.id) {
      art.href = `games.html?game=${encodeURIComponent(game.id)}`;
      art.setAttribute('aria-label', `View details for ${game.title}`);
    }
    void loadArt(art, game, live);
    return art;
  }

  async function loadArt(art, game, live) {
    const primary = game.primaryImage;
    let backglass;
    if (live && game.id && primary?.imageType !== 'backglass') {
      try {
        const { data } = await root.snhSupabase.rpc('snh_public_game_images', { p_game_id: game.id });
        if (Array.isArray(data)) backglass = data.find(image => image?.imageType === 'backglass' && image.url);
      } catch {
        // Keep the catalog photo when the gallery is unavailable.
      }
    }
    const image = backglass || primary;
    if (!image?.url && !image?.displayUrl && !image?.locationValue) return;
    const img = root.document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      if (backglass && primary && img.dataset.fallback !== 'true') {
        img.dataset.fallback = 'true';
        root.SNHGameImages.applyForWidth(img, primary, 61);
      } else {
        img.hidden = true;
      }
    });
    root.SNHGameImages.applyForWidth(img, image, 61);
    art.append(img);
  }

  async function animated(file) {
    if (file.type === 'image/gif') return true;
    if (!['image/png', 'image/webp'].includes(file.type)) return false;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const png = file.type === 'image/png';
    for (let offset = png ? 8 : 12; offset + 8 <= bytes.length;) {
      const typeOffset = offset + (png ? 4 : 0);
      const kind = String.fromCharCode(...bytes.slice(typeOffset, typeOffset + 4));
      if (kind === (png ? 'acTL' : 'ANIM')) return true;
      const size = view.getUint32(offset + (png ? 0 : 4), !png);
      offset += png ? size + 12 : size + 8 + (size % 2);
    }
    return false;
  }
  async function generate(file) {
    // Preserve animation; Canvas would silently flatten it to a single frame.
    if (await animated(file)) return [];
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      if (bitmap.width * bitmap.height > 40000000) throw new Error('Photo exceeds the 40 megapixel processing limit.');
      const output = [];
      for (const target of widths) {
        const width = Math.min(target, bitmap.width);
        if (output.some(v => v.width === width)) continue;
        const height = Math.max(1, Math.round(bitmap.height * width / bitmap.width));
        const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.78));
        if (!blob || blob.type !== 'image/webp') throw new Error('This browser cannot encode WebP photos. Try a current browser.');
        output.push({ target, width, height, blob });
      }
      return output;
    } finally { bitmap.close(); }
  }
  root.SNHGameImages = { variants, apply, applyForWidth, createBackglassThumbnail, generate, widths };
})(typeof window === 'undefined' ? globalThis : window);
