// Unknown /api/partner/v1 paths answer in the partner error format instead of the site's HTML
// 404 page, so a partner's client always gets `{ error: { code, message } }`.
import { partnerError } from "@/app/lib/partner-auth";

function notFound() {
  return partnerError(404, "not_found", "Unknown partner API endpoint, see /docs");
}

export { notFound as GET, notFound as POST, notFound as PUT, notFound as PATCH, notFound as DELETE };
