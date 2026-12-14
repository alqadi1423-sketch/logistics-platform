"use strict";
/* Embedded live map (docs/MAPS.md): a dependency-free slippy-map
   renderer. Tiles are plain <img> loads from the operator-
   configured tile template (MAP_TILE_URL) — no library, no API
   key in code, no tile proxying/caching/scraping. When no tile
   URL is configured (the default) or there are no markers, it
   renders the caller's empty state and loads nothing.
   All user-visible strings are passed in by the caller (merchant
   Arabic UI / tracking i18n dictionary); none live here. */
window.LiveMap = (() => {
  const TILE = 256;
  const clampLat = (lat) => Math.max(-85.0511, Math.min(85.0511, lat));

  /* Web-Mercator world-pixel coordinates at a zoom level. */
  function project(lat, lng, zoom) {
    const scale = TILE * 2 ** zoom;
    const sin = Math.sin((clampLat(lat) * Math.PI) / 180);
    return {
      x: ((lng + 180) / 360) * scale,
      y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
    };
  }
  function unproject(x, y, zoom) {
    const scale = TILE * 2 ** zoom;
    const n = Math.PI - (2 * Math.PI * y) / scale;
    return {
      lat: (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))),
      lng: (x / scale) * 360 - 180,
    };
  }
  function tileUrl(template, z, x, y) {
    const max = 2 ** z;
    const wrappedX = ((x % max) + max) % max;
    return template
      .replace("{z}", String(z))
      .replace("{x}", String(wrappedX))
      .replace("{y}", String(y))
      .replace("{s}", "abc"[Math.abs(x + y) % 3]);
  }
  /* Highest zoom (<= maxZoom) at which all markers fit the box. */
  function fitZoom(markers, width, height, maxZoom) {
    if (markers.length < 2) return Math.min(14, maxZoom);
    for (let zoom = maxZoom; zoom > 1; zoom -= 1) {
      const points = markers.map((m) => project(m.lat, m.lng, zoom));
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      if (
        Math.max(...xs) - Math.min(...xs) <= Math.max(80, width - 96) &&
        Math.max(...ys) - Math.min(...ys) <= Math.max(80, height - 96)
      ) {
        return zoom;
      }
    }
    return 2;
  }

  /**
   * Renders into `container`. Options: tileUrl, attribution,
   * maxZoom, markers [{lat,lng,label,sublabel}], emptyTitle,
   * emptyBody, zoomInLabel, zoomOutLabel.
   * Returns { update(markers), destroy() }.
   */
  function render(container, options) {
    let markers = (options.markers || []).filter(
      (m) => Number.isFinite(m.lat) && Number.isFinite(m.lng),
    );
    const maxZoom = Math.max(1, Math.min(22, options.maxZoom || 18));
    let zoom = null;
    let center = null;
    let destroyed = false;

    container.classList.add("live-map");
    container.textContent = "";
    const tilesEl = document.createElement("div");
    tilesEl.className = "live-map-tiles";
    tilesEl.setAttribute("aria-hidden", "true");
    const markersEl = document.createElement("div");
    markersEl.className = "live-map-markers";
    const emptyEl = document.createElement("div");
    emptyEl.className = "live-map-empty hidden";
    const emptyTitle = document.createElement("h3");
    const emptyBody = document.createElement("p");
    emptyEl.append(emptyTitle, emptyBody);
    const controls = document.createElement("div");
    controls.className = "live-map-controls";
    const zoomIn = document.createElement("button");
    zoomIn.type = "button";
    zoomIn.textContent = "+";
    zoomIn.setAttribute("aria-label", options.zoomInLabel || "Zoom in");
    const zoomOut = document.createElement("button");
    zoomOut.type = "button";
    zoomOut.textContent = "−";
    zoomOut.setAttribute("aria-label", options.zoomOutLabel || "Zoom out");
    controls.append(zoomIn, zoomOut);
    const attributionEl = document.createElement("div");
    attributionEl.className = "live-map-attribution";
    attributionEl.textContent = options.attribution || "";
    container.append(tilesEl, markersEl, emptyEl, controls, attributionEl);

    function draw() {
      if (destroyed) return;
      const width = container.clientWidth || 640;
      const height = container.clientHeight || 360;
      const showMap = Boolean(options.tileUrl) && markers.length > 0;
      emptyEl.classList.toggle("hidden", showMap);
      controls.classList.toggle("hidden", !showMap);
      attributionEl.classList.toggle(
        "hidden",
        !showMap || !options.attribution,
      );
      if (!showMap) {
        emptyTitle.textContent = options.emptyTitle || "";
        emptyBody.textContent = options.emptyBody || "";
        tilesEl.textContent = "";
        markersEl.textContent = "";
        return;
      }
      if (zoom === null || center === null) {
        zoom = fitZoom(markers, width, height, maxZoom);
        center = {
          lat: markers.reduce((sum, m) => sum + m.lat, 0) / markers.length,
          lng: markers.reduce((sum, m) => sum + m.lng, 0) / markers.length,
        };
      }
      const centerPx = project(center.lat, center.lng, zoom);
      const originX = centerPx.x - width / 2;
      const originY = centerPx.y - height / 2;
      const maxTile = 2 ** zoom;
      tilesEl.textContent = "";
      const firstTileX = Math.floor(originX / TILE);
      const firstTileY = Math.floor(originY / TILE);
      const lastTileX = Math.floor((originX + width) / TILE);
      const lastTileY = Math.floor((originY + height) / TILE);
      for (let tx = firstTileX; tx <= lastTileX; tx += 1) {
        for (let ty = firstTileY; ty <= lastTileY; ty += 1) {
          if (ty < 0 || ty >= maxTile) continue;
          const img = document.createElement("img");
          img.src = tileUrl(options.tileUrl, zoom, tx, ty);
          img.alt = "";
          img.loading = "lazy";
          img.draggable = false;
          img.style.left = `${tx * TILE - originX}px`;
          img.style.top = `${ty * TILE - originY}px`;
          tilesEl.append(img);
        }
      }
      markersEl.textContent = "";
      for (const marker of markers) {
        const point = project(marker.lat, marker.lng, zoom);
        const el = document.createElement("div");
        el.className = "live-map-marker";
        el.style.left = `${point.x - originX}px`;
        el.style.top = `${point.y - originY}px`;
        const dot = document.createElement("span");
        dot.className = "live-map-dot";
        const label = document.createElement("span");
        label.className = "live-map-label";
        label.textContent = marker.sublabel
          ? `${marker.label} · ${marker.sublabel}`
          : marker.label || "";
        el.append(dot, label);
        markersEl.append(el);
      }
      zoomIn.disabled = zoom >= maxZoom;
      zoomOut.disabled = zoom <= 1;
    }

    zoomIn.onclick = () => {
      if (zoom !== null && zoom < maxZoom) { zoom += 1; draw(); }
    };
    zoomOut.onclick = () => {
      if (zoom !== null && zoom > 1) { zoom -= 1; draw(); }
    };
    /* Drag to pan (pointer events; touch included). */
    let drag = null;
    container.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".live-map-controls")) return;
      drag = { x: event.clientX, y: event.clientY, center };
      container.setPointerCapture?.(event.pointerId);
    });
    container.addEventListener("pointermove", (event) => {
      if (!drag || zoom === null || !drag.center) return;
      const startPx = project(drag.center.lat, drag.center.lng, zoom);
      center = unproject(
        startPx.x - (event.clientX - drag.x),
        startPx.y - (event.clientY - drag.y),
        zoom,
      );
      draw();
    });
    const endDrag = () => { drag = null; };
    container.addEventListener("pointerup", endDrag);
    container.addEventListener("pointercancel", endDrag);

    let resizeObserver = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => draw());
      resizeObserver.observe(container);
    }
    draw();

    return {
      update(nextMarkers) {
        markers = (nextMarkers || []).filter(
          (m) => Number.isFinite(m.lat) && Number.isFinite(m.lng),
        );
        /* Keep the operator's pan/zoom across auto-refresh; only
           re-fit when markers appear for the first time. */
        if (markers.length === 0) { zoom = null; center = null; }
        draw();
      },
      destroy() {
        destroyed = true;
        resizeObserver?.disconnect();
        container.textContent = "";
        container.classList.remove("live-map");
      },
    };
  }

  return { render, project, unproject, tileUrl, fitZoom };
})();
