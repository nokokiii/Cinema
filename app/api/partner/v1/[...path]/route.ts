// Any other /api/partner/v1/* path: JSON 404 in the partner error convention instead of an HTML page.
import { partnerErrorResponse } from "@/app/lib/partner/errors";

function notFound() {
  return partnerErrorResponse(404, "not_found", "Unknown partner API endpoint, see /docs");
}

export { notFound as GET, notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE };
