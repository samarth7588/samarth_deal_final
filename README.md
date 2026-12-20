# DealNest — Mediator-to-Customer Deal Platform

DealNest is a full-stack web application that enables mediators to publish product deals and helps customers discover products and access external ordering information through a centralized platform.

## Features
- **Product Discovery:** Browse product listings with images, brands, platforms, and pricing details.
- **Automated Metadata Extraction:** Parse unstructured deal messages and extract product information from webpage metadata and URLs.
- **Admin Dashboard:** Create, update, publish, and manage product posts through an authenticated interface.
- **Secure Data Management:** Use Supabase Auth and PostgreSQL Row Level Security (RLS) to protect administrative operations.
- **Image Storage:** Manage product images using Supabase Storage.
- **Publication Lifecycle:** Organize listings with draft, LIVE, and OVER statuses.

## Tech Stack
Next.js, React, TypeScript, Tailwind CSS, Supabase, PostgreSQL, Vercel.

## Getting Started

```bash
git clone https://github.com/deveshree003-oss/order-online.git
cd order-online
npm install
npm run dev
```

Configure the required Supabase environment variables in `.env.local` before starting the application.

## Product image optimization

New product uploads are converted in the browser to WebP at quality 78, stripped of image metadata, and limited to 1600 pixels on the longest side before they are stored. Product image URLs and page layouts remain unchanged. Images in product lists and the admin list load lazily.

To optimize images already in the configured Supabase Storage bucket, set `SUPABASE_SERVICE_ROLE_KEY` in your local `.env.local` file. First run `npm run optimize:images` to get a dry-run estimate. After reviewing it, run `npm run optimize:images -- --apply` to replace images when the WebP version is smaller. The tool preserves each object's storage path (and therefore existing image URLs and database references), corrects orientation, strips metadata, and skips objects that would grow in size. The service-role key must remain private and must not be added to client-side code or committed.

## Public product loading

The homepage loads 12 products initially and requests more as visitors scroll. Searches query the database and return paged results rather than downloading the full product list to the browser. Slot availability checks start only when a product card is near the viewport. The live and over section headings do not show total product counts.

## Supabase migrations

Apply the SQL files in `supabase/migrations` to the project database in timestamp order. `20261030_add_product_post_serial_number.sql` backfills stable serial numbers for existing product posts and configures numbers for future posts. Admin and viewer listings use the same persisted serial value. Public listings refresh when a visitor reloads; the homepage does not maintain a Realtime subscription.

## Future Enhancements
- Visitor analytics and product interaction tracking.
- An admin dashboard for measuring platform usage and impact.
- AI-assisted product categorization and metadata extraction.

## Author
**Deveshree Dhobe** · [GitHub](https://github.com/deveshree003-oss)
