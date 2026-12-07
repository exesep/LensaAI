/* Lensa — pengolahan foto di browser.
   Mengecilkan foto besar agar unggahan cepat dan tetap terbaca model,
   sambil menjaga GIF tetap animasi bila ukurannya wajar. */
(() => {
  'use strict';

  const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const MAX_BYTES = 12 * 1024 * 1024;
  const KEEP_BYTES = 700 * 1024;
  const MAX_SOURCE_BYTES = 48 * 1024 * 1024;
  const MAX_DIM = 1600;
  let counter = 0;

  function bytesOfDataUrl(dataUrl) {
    const comma = String(dataUrl).indexOf(',');
    if (comma < 0) return 0;
    const encoded = String(dataUrl).slice(comma + 1).replace(/\s+/g, '');
    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
  }

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Gagal membaca file.'));
      reader.readAsDataURL(file);
    });
  }

  function loadImage(source) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Gambar tidak bisa dibuka.'));
      image.src = source;
    });
  }

  function jpegName(filename) {
    const base = String(filename || 'foto').replace(/\.[^.]+$/, '').trim() || 'foto';
    return base.slice(0, 80) + '.jpg';
  }

  function item(name, dataUrl, extra) {
    counter += 1;
    return Object.assign(
      {
        id: 'img-' + Date.now().toString(36) + '-' + counter,
        name: name,
        dataUrl: dataUrl,
        size: bytesOfDataUrl(dataUrl),
      },
      extra || {}
    );
  }

  async function prepare(file) {
    if (!file || typeof file.size !== 'number') {
      throw new Error('File tidak valid.');
    }
    if (!ACCEPTED.includes(file.type)) {
      throw new Error('Format foto harus PNG, JPG, WEBP, atau GIF.');
    }
    if (file.size > MAX_SOURCE_BYTES) {
      throw new Error('Foto terlalu besar untuk diproses.');
    }
    if (file.type === 'image/gif' && file.size > MAX_BYTES) {
      throw new Error('GIF terlalu besar. Maksimal 12 MB.');
    }

    const original = await readAsDataUrl(file);
    if (!original.startsWith('data:image/')) {
      throw new Error('File bukan gambar yang didukung.');
    }

    if (file.type === 'image/gif') {
      return item(file.name || 'animasi.gif', original, { mime: 'image/gif' });
    }

    const image = await loadImage(original);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    const originalBytes = bytesOfDataUrl(original);
    const tooBig = width > MAX_DIM || height > MAX_DIM || file.size > KEEP_BYTES;

    if (!tooBig && originalBytes <= MAX_BYTES) {
      return item(file.name || 'foto', original, {
        mime: file.type,
        width: width,
        height: height,
        originalSize: file.size,
      });
    }

    const scale = Math.min(1, MAX_DIM / Math.max(width, height));
    const outWidth = Math.max(1, Math.round(width * scale));
    const outHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = outWidth;
    canvas.height = outHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Browser tidak bisa mengolah foto.');

    // Latar putih agar PNG transparan tidak menjadi hitam saat jadi JPEG.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, outWidth, outHeight);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, outWidth, outHeight);

    let quality = 0.9;
    let output = canvas.toDataURL('image/jpeg', quality);
    while (bytesOfDataUrl(output) > MAX_BYTES && quality > 0.55) {
      quality -= 0.1;
      output = canvas.toDataURL('image/jpeg', quality);
    }

    const outputBytes = bytesOfDataUrl(output);
    if (outputBytes > MAX_BYTES) {
      throw new Error('Foto masih terlalu besar setelah dikompres.');
    }
    if (outputBytes > originalBytes && originalBytes <= MAX_BYTES) {
      return item(file.name || 'foto', original, {
        mime: file.type,
        width: width,
        height: height,
        originalSize: file.size,
      });
    }

    return item(jpegName(file.name), output, {
      mime: 'image/jpeg',
      width: outWidth,
      height: outHeight,
      originalSize: file.size,
    });
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  window.LensaImages = {
    prepare,
    formatBytes,
    bytesOfDataUrl,
    ACCEPTED,
    MAX_BYTES,
    MAX_FILES: 4,
  };
})();
