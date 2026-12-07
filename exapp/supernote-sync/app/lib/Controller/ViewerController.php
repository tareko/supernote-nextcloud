<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Controller;

use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\DataDisplayResponse;
use OCP\AppFramework\Http\JSONResponse;
use OCP\Files\File;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\IRequest;
use OCP\IUserSession;

/**
 * Streams Supernote-related files to the viewer (session-authenticated,
 * permission-respecting — unlike a direct DAV fetch, no app password needed).
 */
class ViewerController extends Controller {
	public function __construct(
		IRequest $request,
		private IUserSession $userSession,
		private IRootFolder $rootFolder,
	) {
		parent::__construct('supernote_sync', $request);
	}

	private function getFile(int $fileId): File {
		$uid = $this->userSession->getUser()?->getUID();
		if ($uid === null) {
			throw new NotFoundException('not logged in');
		}
		$files = $this->rootFolder->getUserFolder($uid)->getById($fileId);
		foreach ($files as $f) {
			if ($f instanceof File) {
				return $f;
			}
		}
		throw new NotFoundException('file not found');
	}

	/**
	 * GET /apps/supernote_sync/viewer/file/{fileId} — raw bytes
	 * @NoAdminRequired
	 * @NoCSRFRequired
	 */
	public function file(int $fileId): DataDisplayResponse {
		try {
			$f = $this->getFile($fileId);
		} catch (NotFoundException) {
			return new DataDisplayResponse('not found', Http::STATUS_NOT_FOUND);
		}
		$resp = new DataDisplayResponse($f->getContent());
		$resp->addHeader('Content-Type', $f->getMimetype() ?: 'application/octet-stream');
		$resp->addHeader('Cache-Control', 'private, max-age=60');
		return $resp;
	}

	/**
	 * GET /apps/supernote_sync/viewer/resolve?path=/Supernote/x.note
	 * Resolves a user-file path to {fileId} for the viewer.
	 * @NoAdminRequired
	 * @NoCSRFRequired
	 */
	public function resolve(string $path = ''): JSONResponse {
		$uid = $this->userSession->getUser()?->getUID();
		if ($uid === null || $path === '') {
			return new JSONResponse(['error' => 'missing path'], Http::STATUS_BAD_REQUEST);
		}
		$path = '/' . ltrim(trim($path), '/');
		try {
			$f = $this->rootFolder->getUserFolder($uid)->get($path);
			if ($f instanceof File) {
				return new JSONResponse(['fileId' => $f->getId(), 'name' => $f->getName()]);
			}
		} catch (\OCP\Files\NotFoundException) {
		}
		return new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
	}

	/**
	 * GET /apps/supernote_sync/viewer/sibling/{fileId}/{suffix} — find
	 * "<name>.<suffix>" next to the given file (e.g. the .mark for a PDF).
	 * Returns {found: bool, fileId: int|null}.
	 * @NoAdminRequired
	 * @NoCSRFRequired
	 */
	public function sibling(int $fileId, string $suffix): JSONResponse {
		try {
			$f = $this->getFile($fileId);
		} catch (NotFoundException) {
			return new JSONResponse(['found' => false, 'fileId' => null], Http::STATUS_NOT_FOUND);
		}
		$plain = preg_replace('/[^a-z0-9]/i', '', $suffix);
		$name = $f->getName();
		// Supernote companions append to the full name: "Doc.pdf" -> "Doc.pdf.mark"
		$candidates = [$name . '.' . $plain, preg_replace('/\.[^.]+$/', '', $name) . '.' . $plain];
		// reverse: from "Doc.pdf.mark", the pdf is "Doc.pdf"
		if (str_ends_with($name, '.mark')) {
			$stripped = substr($name, 0, -5);
			$candidates[] = $stripped;
			$candidates[] = $stripped . '.' . $plain;
		}
		foreach ($candidates as $cand) {
			try {
				$sib = $f->getParent()->get($cand);
				if ($sib instanceof File) {
					return new JSONResponse(['found' => true, 'fileId' => $sib->getId()]);
				}
			} catch (NotFoundException) {
				// try next candidate
			}
		}
		return new JSONResponse(['found' => false, 'fileId' => null]);
	}
}
