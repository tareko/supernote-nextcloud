/**
 * Supernote Sync — personal settings.
 * Lets each user link their Supernote device account to their own Nextcloud
 * user: notes then sync directly into their own space.
 */
(function () {
	'use strict';

	function token() {
		return (typeof getNextcloudRequestToken === 'function')
			? getNextcloudRequestToken()
			: (window.OC && OC.requestToken) || '';
	}

	function el(tag, attrs, children) {
		var node = document.createElement(tag);
		attrs = attrs || {};
		Object.keys(attrs).forEach(function (k) {
			if (k === 'text') { node.textContent = attrs[k]; }
			else if (k === 'class') { node.className = attrs[k]; }
			else { node.setAttribute(k, attrs[k]); }
		});
		(children || []).forEach(function (c) {
			if (c === null || c === undefined || c === '') { return; }
			if (typeof c === 'string') { node.appendChild(document.createTextNode(c)); }
			else { node.appendChild(c); }
		});
		return node;
	}

	function api(method, path, body) {
		return fetch(OC.generateUrl('/ocs/v2.php/apps/supernote_sync/api/v1/' + path), {
			method: method,
			headers: {
				'Content-Type': 'application/json',
				'Accept': 'application/json',
				'OCS-APIRequest': 'true',
				'requesttoken': token(),
			},
			credentials: 'same-origin',
			body: body ? JSON.stringify(body) : undefined,
		}).then(function (r) {
			return r.json().then(function (j) {
				var data = (j && j.ocs && j.ocs.data) ? j.ocs.data : j;
				if (!r.ok || (j && j.ocs && j.ocs.meta && j.ocs.meta.status !== 'ok')) {
					throw new Error((data && data.error) || ('HTTP ' + r.status));
				}
				return data;
			});
		});
	}

	function render(root, status) {
		root.innerHTML = '';

		root.appendChild(el('h3', { text: 'Supernote Sync' }));

		if (status.linked) {
			var a = status.account || {};
			root.appendChild(el('p', {}, [
				el('strong', { text: 'Linked. ' }),
				'Device account ',
				el('code', { text: a.email || '?' }),
				' syncs into your own space under ',
				el('code', { text: (a.nc_path || 'Supernote') + '/' }),
			]));
			root.appendChild(el('p', { class: 'settings-hint', text: 'Gateway URL for the tablet: ' + (status.gateway_url || '') + ' — account ' + (a.email || '') + ', password as set below.' }));
			var change = el('button', { class: 'button', text: 'Change password' });
			var unlinkBtn = el('button', { class: 'button error-button', text: 'Unlink' });
			var msg = el('span', {});
			root.appendChild(el('p', {}, [change, ' ', unlinkBtn, ' ', msg]));

			change.addEventListener('click', function () { renderForm(root, status, true); });
			unlinkBtn.addEventListener('click', function () {
				unlinkBtn.disabled = true;
				api('POST', 'personal/unlink').then(function () { load(root); })
					.catch(function (e) { msg.textContent = ' ' + e.message; unlinkBtn.disabled = false; });
			});
		} else {
			renderForm(root, status, false);
		}
	}

	function renderForm(root, status, isChange) {
		root.innerHTML = '';
		root.appendChild(el('h3', { text: 'Supernote Sync' }));
		if (!isChange) {
			root.appendChild(el('p', { class: 'settings-hint', text: 'Link your Supernote device account: your notes will sync directly into your own Nextcloud files (no shares needed).' }));
		} else {
			root.appendChild(el('p', { class: 'settings-hint', text: 'Set a new device password — enter the same one on the tablet afterwards.' }));
		}

		var form = el('form');
		function field(label, name, type, value) {
			var id = 'sns-' + name;
			var p = el('p', {});
			var input = el('input', { id: id, name: name, type: type, value: value || '', autocomplete: 'off', placeholder: name === 'email' ? 'you@example.com' : '' });
			if (name === 'email') { input.setAttribute('list', 'sns-email'); }
			var label = el('label', { for: id, text: label + ' ' });
			label.appendChild(input);
			p.appendChild(label);
			form.appendChild(p);
			return input;
		}
		var email = field('Device account email', 'email', 'email', status.account ? status.account.email : '');
		var pass = field('Device password (type on the tablet)', 'password', 'password');
		var msg = el('span', { class: 'sns-msg' });

		var submit = el('button', { class: 'button primary', type: 'submit', text: isChange ? 'Save password' : 'Link my Supernote' });
		form.appendChild(submit);
		form.appendChild(msg);

		form.addEventListener('submit', function (e) {
			e.preventDefault();
			submit.disabled = true;
			msg.textContent = '';
			api('POST', 'personal', { email: email.value, password: pass.value })
				.then(function (r) {
					msg.textContent = ' ✓ Linked as ' + r.email + ' — now enter this email + password on the tablet (Private Cloud: ' + (status.gateway_url || '') + ').';
					setTimeout(function () { load(root); }, 2500);
				})
				.catch(function (err) {
					msg.textContent = ' ' + err.message;
					submit.disabled = false;
				});
		});

		root.appendChild(form);
		root.appendChild(el('p', { class: 'settings-hint', text: 'The password above is only for the tablet↔sync login — pick something the Supernote keyboard can type. Your Nextcloud login is never used; a dedicated app password ("Supernote Sync") is created automatically and can be revoked under Settings → Security.' }));
	}

	function load(root) {
		api('GET', 'personal').then(function (status) { render(root, status); })
			.catch(function (e) {
				root.innerHTML = '';
				root.appendChild(el('p', { class: 'warning', text: 'Failed to load Supernote Sync status: ' + e.message }));
			});
	}

	document.addEventListener('DOMContentLoaded', function () {
		var root = document.getElementById('supernote-sync-personal');
		if (root) { load(root); }
	});
})();
