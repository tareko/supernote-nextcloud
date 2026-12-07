/**
 * Supernote Viewer — renders .note notebooks and .mark-annotated PDFs.
 * .note pages and .mark ink layers decode locally (supernote-format.js);
 * PDFs render via bundled pdf.js with ink + highlight overlays.
 */
(function () {
	'use strict';

	if (window.pdfjsLib) {
		window.pdfjsLib.GlobalWorkerOptions.workerSrc =
			OC.generateUrl('/apps/supernote_sync/js/vendor/pdf.worker.min.js');
	}

	var fileId = parseInt(document.getElementById('sns-file-id').value, 10);
	var stage = document.getElementById('sns-stage');
	var msg = document.getElementById('sns-msg');
	var titleEl = document.getElementById('sns-title');
	var pageInd = document.getElementById('sns-page');
	var state = {
		mode: null,        // 'note' | 'pdf'
		notebook: null,    // parsed .note/.mark
		pdf: null,         // pdf.js doc
		page: 0,
		total: 0,
		markInk: {},       // pageIndex -> {width, height, canvas}
		annotations: null, // mark annotations json
	};

	function fail(text) { msg.textContent = text; }

	function fetchArrayBuffer(url) {
		return fetch(url, { credentials: 'same-origin' }).then(function (r) {
			if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
			return r.arrayBuffer();
		});
	}

	function fileUrl(id) {
		return OC.generateUrl('/apps/supernote_sync/viewer/file/{id}', { id: id });
	}

	function rgbaToCanvas(img) {
		var c = document.createElement('canvas');
		c.width = img.width; c.height = img.height;
		var ctx = c.getContext('2d');
		var id = ctx.createImageData(img.width, img.height);
		id.data.set(img.rgba);
		ctx.putImageData(id, 0, 0);
		return c;
	}

	// ---- .note / standalone .mark rendering ----
	function renderNotePage(idx) {
		stage.innerHTML = '';
		var img = SupernoteFormat.renderPage(state.notebook, idx);
		var wrap = document.createElement('div');
		wrap.className = 'page-wrap';
		var scale = Math.min(1, (window.innerWidth - 60) / img.width);
		var c = rgbaToCanvas(img);
		c.style.width = Math.floor(img.width * scale) + 'px';
		c.style.height = Math.floor(img.height * scale) + 'px';
		wrap.appendChild(c);
		stage.appendChild(wrap);
		pageInd.textContent = (idx + 1) + ' / ' + state.total;
		state.page = idx;
	}

	// ---- .mark ink layer (transparent handwriting) ----
	function renderInkLayer(nb, idx) {
		if (state.markInk[idx] !== undefined) return state.markInk[idx];
		var out = null;
		try {
			var page = nb.pages[idx];
			if (page && page.layers && page.layers.length) {
				// decode MAINLAYER without the white background: re-render
				// manually so ink stays transparent for overlay compositing
				var horizontal = /HORIZONTAL/i.test(String(page.orientation || ''));
				var layer = null;
				for (var i = 0; i < page.layers.length; i++) {
					if (page.layers[i].name === 'MAINLAYER' && page.layers[i].bitmap) { layer = page.layers[i]; break; }
				}
				if (layer) {
					var img = SupernoteFormat.decodeRattaRle(layer.bitmap, nb.width, nb.height, { horizontal: horizontal });
					out = rgbaToCanvas(img);
				}
			}
		} catch (e) { out = null; }
		state.markInk[idx] = out;
		return out;
	}

	// ---- PDF + mark overlay ----
	function renderPdfPage(idx) {
		stage.innerHTML = '';
		state.pdf.getPage(idx + 1).then(function (page) {
			var scale = Math.min(2, (window.innerWidth - 60) / page.getViewport({ scale: 1 }).width);
			var vp = page.getViewport({ scale: scale });
			var wrap = document.createElement('div');
			wrap.className = 'page-wrap';

			var base = document.createElement('canvas');
			base.width = vp.width; base.height = vp.height;
			var over = document.createElement('canvas');
			over.className = 'overlay';
			over.width = vp.width; over.height = vp.height;

			wrap.appendChild(base); wrap.appendChild(over); stage.appendChild(wrap);
			pageInd.textContent = (idx + 1) + ' / ' + state.total;
			state.page = idx;

			var renderTask = page.render({ canvasContext: base.getContext('2d'), viewport: vp });
			return renderTask.promise.then(function () { drawOverlay(over, idx, vp); });
		}).catch(function (e) { fail('PDF render error: ' + e.message); });
	}

	function drawOverlay(over, idx, vp) {
		var ctx = over.getContext('2d');
		ctx.clearRect(0, 0, over.width, over.height);

		// highlights from the annotations JSON (mupdfRectList = PDF points,
		// top-left origin — same convention as the pdf.js viewport)
		if (state.showHl && state.annotations) {
			var anns = state.annotations[String(idx)] || [];
			var colors = ['rgba(255,235,59,0.40)', 'rgba(0,200,83,0.35)', 'rgba(41,182,246,0.35)',
				'rgba(255,112,67,0.35)', 'rgba(206,147,216,0.35)'];
			anns.forEach(function (a) {
				var rects = a.mupdfRectList || [];
				rects.forEach(function (r) {
					var color = colors[(a.colorType || 0) % colors.length];
					if (a.annotationType === 1 || a.annotationType === 2) {
						// underline / strike styles draw a line at the rect bottom
						ctx.strokeStyle = color.replace(/0\.\d+\)/, '0.9)');
						ctx.lineWidth = 1.5 * (vp.scale / 1.5);
						ctx.beginPath();
						var y = a.annotationType === 2 ? (r.y0 + r.y1) / 2 : r.y1;
						ctx.moveTo(r.x0 * vp.scale, y * vp.scale);
						ctx.lineTo(r.x1 * vp.scale, y * vp.scale);
						ctx.stroke();
					} else {
						ctx.fillStyle = color;
						ctx.fillRect(r.x0 * vp.scale, r.y0 * vp.scale,
							(r.x1 - r.x0) * vp.scale, (r.y1 - r.y0) * vp.scale);
					}
				});
			});
		}

		// handwriting ink from the .mark container, scaled to the page
		if (state.showInk && state.notebook) {
			var ink = renderInkLayer(state.notebook, idx);
			if (ink) {
				ctx.drawImage(ink, 0, 0, ink.width, ink.height, 0, 0, over.width, over.height);
			}
		}
	}

	function redraw() {
		if (state.mode === 'note') {
			renderNotePage(state.page);
		} else if (state.mode === 'pdf') {
			renderPdfPage(state.page);
		}
	}

	// ---- boot: figure out what we're looking at ----
	function boot(fileId) {
		fetchArrayBuffer(fileUrl(fileId)).then(function (buf) {
		var head = new Uint8Array(buf, 0, 4);
		var magic = String.fromCharCode(head[0], head[1], head[2], head[3]);
		if (magic === 'note' || magic === 'mark') {
			state.notebook = SupernoteFormat.parse(buf);
			if (state.notebook.annotations) state.annotations = state.notebook.annotations;
			if (magic === 'note') {
				state.mode = 'note';
				state.total = state.notebook.pages.length;
				titleEl.textContent = 'Notebook';
				renderNotePage(0);
				return null;
			}
			// standalone .mark: try to find the sibling PDF
			return fetch(OC.generateUrl('/apps/supernote_sync/viewer/sibling/{id}/{suffix}',
				{ id: fileId, suffix: 'pdf' }), { credentials: 'same-origin' })
				.then(function (r) { return r.json(); })
				.then(function (j) {
					if (j.found) return j.fileId;
					// no PDF: show the ink pages on paper
					state.mode = 'note';
					state.total = state.notebook.pages.length;
					titleEl.textContent = 'Ink layers (no sibling PDF)';
					renderNotePage(0);
					return null;
				});
		}
		// treat as PDF
		return fileId;
	}).then(function (pdfId) {
		if (pdfId === null) return;
		return pdfjsLib.getDocument(fileUrl(pdfId)).promise.then(function (pdf) {
			state.mode = 'pdf';
			state.pdf = pdf;
			state.total = pdf.numPages;
			titleEl.textContent = 'PDF';
			// if opened on the PDF, look for the sibling .mark
			if (!state.notebook) {
				return fetch(OC.generateUrl('/apps/supernote_sync/viewer/sibling/{id}/{suffix}',
					{ id: fileId, suffix: 'mark' }), { credentials: 'same-origin' })
					.then(function (r) { return r.json(); })
					.then(function (j) {
						if (j.found) {
							return fetchArrayBuffer(fileUrl(j.fileId)).then(function (b) {
								state.notebook = SupernoteFormat.parse(b);
								if (state.notebook.annotations) state.annotations = state.notebook.annotations;
								titleEl.textContent = 'PDF + markup';
							});
						}
					});
			}
		}).then(function () { renderPdfPage(0); });
		}).catch(function (e) { fail('Failed to open: ' + e.message); });
	}

	// entry: file id from the page, or resolve from ?path= (viewer framework)
	(function start() {
		var qs = new URLSearchParams(window.location.search);
		var pathParam = qs.get('path');
		if (fileId > 0 || !pathParam) {
			boot(fileId);
			return;
		}
		fetch(OC.generateUrl('/apps/supernote_sync/viewpath?path=' + encodeURIComponent(pathParam)), {
			credentials: 'same-origin',
		}).then(function (r) { return r.json(); }).then(function (j) {
			if (j && j.fileId) { boot(j.fileId); }
			else { fail('Could not resolve path: ' + pathParam); }
		}).catch(function (e) { fail('Resolve failed: ' + e.message); });
	})();

	// ---- toolbar ----
	document.getElementById('sns-prev').addEventListener('click', function () {
		if (state.page > 0) { redraw(state.page - 1); }
	});
	document.getElementById('sns-next').addEventListener('click', function () {
		if (state.page < state.total - 1) { redraw(state.page + 1); }
	});
	function redraw(p) { if (p !== undefined) state.page = p; redrawCurrent(); }
	function redrawCurrent() {
		if (state.mode === 'note') renderNotePage(state.page);
		else if (state.mode === 'pdf') renderPdfPage(state.page);
	}
	document.getElementById('sns-close').addEventListener('click', function () {
		// works both standalone and embedded in the Files overlay
		if (window.parent && window.parent !== window) {
			window.parent.postMessage({ type: 'sns-viewer-close' }, '*');
		}
		try { window.close(); } catch (e) { /* iframe */ }
	});
	state.showInk = true; state.showHl = true;
	document.getElementById('sns-ink').addEventListener('change', function (e) {
		state.showInk = e.target.checked; redrawCurrent();
	});
	document.getElementById('sns-hl').addEventListener('change', function (e) {
		state.showHl = e.target.checked; redrawCurrent();
	});
	document.addEventListener('keydown', function (e) {
		if (e.key === 'ArrowLeft') { if (state.page > 0) redraw(state.page - 1); }
		if (e.key === 'ArrowRight') { if (state.page < state.total - 1) redraw(state.page + 1); }
	});
})();
