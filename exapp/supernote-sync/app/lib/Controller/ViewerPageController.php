<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Controller;

use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IRequest;

/**
 * Full-page viewer: /apps/supernote_sync/viewer/{fileId}
 */
class ViewerPageController extends Controller {
	public function __construct(IRequest $request) {
		parent::__construct('supernote_sync', $request);
	}

	/**
	 * @NoAdminRequired
	 * @NoCSRFRequired
	 */
	public function show(int $fileId): TemplateResponse {
		\OCP\Util::addScript('supernote_sync', 'vendor/pdf.min');
		\OCP\Util::addScript('supernote_sync', 'supernote-format');
		\OCP\Util::addScript('supernote_sync', 'viewer');
		return new TemplateResponse('supernote_sync', 'viewer', ['file_id' => $fileId], 'blank');
	}
}
