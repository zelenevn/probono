import { type HttpHandler, HttpResponse, http } from 'msw'
import { applicationsEndpoint } from './submit'

// Sample answer of the application endpoint, replayed by MSW when VITE_MOCKS=1. It mirrors the
// platform Worker: 202 { status: 'received', id }, nothing stored.
export const handlers: HttpHandler[] = [
  http.post(applicationsEndpoint(), () =>
    HttpResponse.json({ status: 'received', id: 'app_sample_0001' }, { status: 202 }),
  ),
]
