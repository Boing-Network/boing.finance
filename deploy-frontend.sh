#!/bin/bash

# Frontend Deployment Script for Cloudflare Pages
# Usage: ./deploy-frontend.sh production
#
# This script builds and deploys the frontend to Cloudflare Pages.
# For automated deployments, use GitHub Actions workflows instead.

set -e

if [ "${1:-}" != "production" ]; then
    echo "Usage: ./deploy-frontend.sh production" >&2
    exit 1
fi
ENVIRONMENT=production
PROJECT_NAME=boing-finance-prod

echo "🚀 Deploying boing.finance frontend to $ENVIRONMENT..."

# Navigate to frontend directory
cd frontend

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
    echo "📦 Installing dependencies..."
    npm install
fi

npm run build:prod
wrangler pages deploy dist --project-name="$PROJECT_NAME" --branch=main
echo "Updated https://boing-finance-prod.pages.dev"
