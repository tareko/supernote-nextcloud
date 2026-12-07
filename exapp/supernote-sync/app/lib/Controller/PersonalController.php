<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Controller;

use OC\Authentication\Token\IToken;
use OC\Authentication\Token\IProvider as ITokenProvider;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\DataResponse;
use OCP\AppFramework\OCSController;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IUserSession;

/**
 * Personal (per-user) OCS endpoints: each Nextcloud user links their
 * Supernote device account to their own user. The app mints an NC app token
 * for the session user (never their login password) and registers the
 * mapping in the companion service over the internal, admin-token-authed hop.
 */
class PersonalController extends OCSController {
	public function __construct(
		IRequest $request,
		private IConfig $config,
		private IUserSession $userSession,
		private ITokenProvider $tokenProvider,
	) {
		parent::__construct('supernote_sync', $request);
	}

	private function uid(): ?string {
		$u = $this->userSession->getUser();
		return $u ? $u->getUID() : null;
	}

	/** Call the companion service admin API. Returns [status, decoded]. */
	private function service(string $method, string $path, ?array $body = null): array {
		$base = rtrim($this->config->getAppValue('supernote_sync', 'service_url', 'http://sync:19080'), '/');
		$token = $this->config->getAppValue('supernote_sync', 'admin_token', '');
		$ch = curl_init($base . $path);
		$headers = ['X-Admin-Token: ' . $token];
		if ($body !== null) {
			curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));
			$headers[] = 'Content-Type: application/json';
		}
		curl_setopt_array($ch, [
			CURLOPT_CUSTOMREQUEST => $method,
			CURLOPT_RETURNTRANSFER => true,
			CURLOPT_HTTPHEADER => $headers,
			CURLOPT_TIMEOUT => 10,
		]);
		$raw = curl_exec($ch);
		$code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
		return [$code, $raw ? json_decode($raw, true) : null];
	}

	/**
	 * GET /ocs/v2.php/apps/supernote_sync/api/v1/personal — mapping status
	 * @NoAdminRequired
	 */
	public function status(): DataResponse {
		$uid = $this->uid();
		if ($uid === null) {
			return new DataResponse(['error' => 'Not logged in'], Http::STATUS_UNAUTHORIZED);
		}
		[$code, $data] = $this->service('GET', '/admin/accounts');
		if ($code !== 200 || !is_array($data['accounts'] ?? null)) {
			return new DataResponse(['error' => 'Service unreachable'], Http::STATUS_BAD_GATEWAY);
		}
		$mine = null;
		foreach ($data['accounts'] as $a) {
			if (($a['nc_user'] ?? null) === $uid) { $mine = $a; break; }
		}
		return new DataResponse([
			'uid' => $uid,
			'linked' => $mine !== null,
			'account' => $mine,
			'gateway_url' => $this->config->getAppValue('supernote_sync', 'gateway_url', 'https://sn.example.org'),
		]);
	}

	/**
	 * POST /ocs/v2.php/apps/supernote_sync/api/v1/personal {email, password}
	 * @NoAdminRequired
	 */
	public function link(string $email = null, string $password = null): DataResponse {
		$uid = $this->uid();
		if ($uid === null) {
			return new DataResponse(['error' => 'Not logged in'], Http::STATUS_UNAUTHORIZED);
		}
		$email = trim((string)$email);
		if ($email === '' || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
			return new DataResponse(['error' => 'A valid device account email is required'], Http::STATUS_BAD_REQUEST);
		}
		if (strlen((string)$password) < 4) {
			return new DataResponse(['error' => 'Device password too short (min 4 chars)'], Http::STATUS_BAD_REQUEST);
		}

		// Mint a dedicated DAV-scoped app token — the credential the sync
		// service uses for WebDAV as this user. NOT the login password;
		// revocable under Settings → Security at any time.
		$appPassword = substr(bin2hex(random_bytes(36)), 0, 72);
		try {
			$this->tokenProvider->generateToken(
				$appPassword,
				$uid,
				$uid,
				null,
				'Supernote Sync',
				IToken::PERMANENT_TOKEN,
				IToken::DO_NOT_REMEMBER,
				['filesystem' => true],
				null
			);
		} catch (\Throwable $e) {
			return new DataResponse(['error' => 'Could not create app token: ' . $e->getMessage()], Http::STATUS_INTERNAL_SERVER_ERROR);
		}

		[$code, $data] = $this->service('POST', '/admin/accounts/link', [
			'email' => strtolower($email),
			'password' => $password,
			'ncUser' => $uid,
			'ncPass' => $appPassword,
			'ncPath' => 'Supernote',
		]);
		if ($code !== 200 || empty($data['success'])) {
			$msg = $data['errorMsg'] ?? ('service error ' . $code);
			return new DataResponse(['error' => $msg], Http::STATUS_BAD_GATEWAY);
		}
		return new DataResponse([
			'linked' => true,
			'email' => $data['email'] ?? strtolower($email),
			'ncUser' => $uid,
			'ncPath' => $data['ncPath'] ?? 'Supernote',
		]);
	}

	/**
	 * POST /ocs/v2.php/apps/supernote_sync/api/v1/personal/unlink
	 * @NoAdminRequired
	 */
	public function unlink(): DataResponse {
		$uid = $this->uid();
		if ($uid === null) {
			return new DataResponse(['error' => 'Not logged in'], Http::STATUS_UNAUTHORIZED);
		}
		[$code, $data] = $this->service('GET', '/admin/accounts');
		if ($code !== 200) {
			return new DataResponse(['error' => 'Service unreachable'], Http::STATUS_BAD_GATEWAY);
		}
		$mine = null;
		foreach (($data['accounts'] ?? []) as $a) {
			if (($a['nc_user'] ?? null) === $uid) { $mine = $a; break; }
		}
		if ($mine === null) {
			return new DataResponse(['unlinked' => true, 'note' => 'no mapping existed']);
		}
		[$code2, $data2] = $this->service('POST', '/admin/accounts/' . $mine['id'] . '/unmap');
		if ($code2 !== 200 || empty($data2['success'])) {
			return new DataResponse(['error' => $data2['errorMsg'] ?? 'unmap failed'], Http::STATUS_BAD_GATEWAY);
		}
		return new DataResponse(['unlinked' => true]);
	}
}
