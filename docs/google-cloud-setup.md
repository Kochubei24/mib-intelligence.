# Google Cloud setup for MIB Intelligence

This guide prepares the Google Cloud resources used by the GitHub Actions workflows. It does not deploy the bot or change Telegram's webhook.

## 1. Create a project and enable billing

Create a Google Cloud project, attach a billing account, and select a region close to your users. Cloud Run may fit within its free usage allowance, but Cloud SQL PostgreSQL is a separate paid resource. Check the current estimate in the Google Cloud pricing calculator before creating the database.

Set local CLI variables:

```bash
export PROJECT_ID="YOUR_GOOGLE_CLOUD_PROJECT_ID"
export REGION="europe-central2"
export PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
gcloud config set project "$PROJECT_ID"
```

Enable the APIs:

```bash
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  cloudresourcemanager.googleapis.com \
  serviceusage.googleapis.com
```

## 2. Create the image repository

```bash
gcloud artifacts repositories create mib-images \
  --repository-format=docker \
  --location="$REGION" \
  --description="MIB Intelligence Cloud Run images"
```

## 3. Create PostgreSQL

Create a Cloud SQL for PostgreSQL 16 instance in the same region as Cloud Run. Choose the smallest machine and storage configuration suitable for the expected workload; Cloud SQL has a recurring charge.

Create the application database and user:

```bash
gcloud sql databases create mib_intelligence --instance="YOUR_CLOUD_SQL_INSTANCE"
read -rsp "Set a strong PostgreSQL password: " DB_PASS
printf '\n'
gcloud sql users create mib_app \
  --instance="YOUR_CLOUD_SQL_INSTANCE" \
  --password="$DB_PASS"
unset DB_PASS
```

Use the instance connection name in the form `PROJECT_ID:REGION:INSTANCE_NAME`. Do not commit the database password or paste it into chat.

## 4. Create service accounts

Create separate identities for deployment and runtime:

```bash
gcloud iam service-accounts create mib-github-deployer
gcloud iam service-accounts create mib-runtime
```

Set the emails:

```bash
export DEPLOY_SA="mib-github-deployer@$PROJECT_ID.iam.gserviceaccount.com"
export RUNTIME_SA="mib-runtime@$PROJECT_ID.iam.gserviceaccount.com"
```

Grant the runtime identity access to Cloud SQL and Secret Manager:

```bash
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$RUNTIME_SA" \
  --role="roles/cloudsql.client"

# Grant runtime access only to the seven secrets used by this service.
for secret in \
  mib-telegram-bot-token \
  mib-webhook-secret \
  mib-creator-telegram-id \
  mib-langsearch-api-key \
  mib-zai-api-key \
  mib-gemini-api-key \
  mib-postgres-password; do
  gcloud secrets add-iam-policy-binding "$secret" \
    --member="serviceAccount:$RUNTIME_SA" \
    --role="roles/secretmanager.secretAccessor"
done

# Allow GitHub's deploy identity to add versions to the six app secrets.
# The database password is added once manually and is not synced from GitHub.
for secret in \
  mib-telegram-bot-token \
  mib-webhook-secret \
  mib-creator-telegram-id \
  mib-langsearch-api-key \
  mib-zai-api-key \
  mib-gemini-api-key; do
  gcloud secrets add-iam-policy-binding "$secret" \
    --member="serviceAccount:$DEPLOY_SA" \
    --role="roles/secretmanager.secretVersionAdder"
done
```

Grant the deployment identity permission to deploy and push images:

```bash
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$DEPLOY_SA" \
  --role="roles/run.admin"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$DEPLOY_SA" \
  --role="roles/artifactregistry.writer"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$DEPLOY_SA" \
  --role="roles/serviceusage.serviceUsageConsumer"

gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA" \
  --member="serviceAccount:$DEPLOY_SA" \
  --role="roles/iam.serviceAccountUser"
```

## 5. Configure GitHub Workload Identity Federation

Create a pool and OIDC provider restricted to this repository and the `main` branch:

```bash
gcloud iam workload-identity-pools create github-actions \
  --location="global" \
  --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc github \
  --location="global" \
  --workload-identity-pool="github-actions" \
  --display-name="MIB Intelligence repository" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository == 'Kochubei24/mib-intelligence.' && assertion.ref == 'refs/heads/main'"
```

Allow that repository identity to impersonate the deployment account:

```bash
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github-actions/attribute.repository/Kochubei24/mib-intelligence."
```

The provider resource name is:

```text
projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github-actions/providers/github
```

## 6. Add application credentials to Secret Manager

Create these Secret Manager secrets and add their values. Use the same values currently stored in the repository's GitHub Actions secrets; do not rotate them as part of the infrastructure migration unless separately intended.

- `mib-telegram-bot-token`
- `mib-webhook-secret`
- `mib-creator-telegram-id`
- `mib-langsearch-api-key`
- `mib-zai-api-key`
- `mib-gemini-api-key`
- `mib-postgres-password`

Create the seven secret resources once:

```bash
for secret in \
  mib-telegram-bot-token \
  mib-webhook-secret \
  mib-creator-telegram-id \
  mib-langsearch-api-key \
  mib-zai-api-key \
  mib-gemini-api-key \
  mib-postgres-password; do
  gcloud secrets create "$secret" --replication-policy=automatic
done
```

The Cloud Run deploy workflow automatically copies the six existing application credentials from GitHub Actions secrets into new Secret Manager versions. You do not need to retrieve or re-enter those values. Add the PostgreSQL password as the initial version of `mib-postgres-password` locally:

```bash
read -rsp "PostgreSQL password: " DB_PASS
printf '\\n'
printf %s "$DB_PASS" | gcloud secrets versions add mib-postgres-password --data-file=-
unset DB_PASS
```

Keep secret values out of source control, issue comments, and chat messages.

## 7. Add GitHub repository variables and secrets

In GitHub: **Settings → Secrets and variables → Actions**.

Create these repository variables:

| Variable | Value |
|---|---|
| `GCP_PROJECT_ID` | Your Google Cloud project ID |
| `GCP_REGION` | The selected region |
| `GCP_ARTIFACT_REPOSITORY` | `mib-images` |
| `GCP_CLOUD_RUN_SERVICE` | `mib-intelligence` |
| `GCP_CLOUD_SQL_INSTANCE` | `PROJECT_ID:REGION:INSTANCE_NAME` |
| `GCP_DB_NAME` | `mib_intelligence` |
| `GCP_DB_USER` | `mib_app` |
| `GCP_RUNTIME_SERVICE_ACCOUNT` | Full `mib-runtime` service-account email |

Create these repository secrets:

| Secret | Value |
|---|---|
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Full provider resource name from step 5 |
| `GCP_SERVICE_ACCOUNT` | Full `mib-github-deployer` service-account email |

The first successful deployment prints the Cloud Run service URL. Save it as the repository variable `CLOUD_RUN_SERVICE_URL` before running the Telegram webhook connection workflow.

## 8. Deployment order

1. Complete the Google Cloud setup above.
2. Merge the reviewed migration PR.
3. Run **Deploy MIB Intelligence to Google Cloud Run** from the `main` branch.
4. Confirm the workflow's Cloud Run health check passes.
5. Seed PostgreSQL from the D1 export and validate imported row counts.
6. For the final sync, run **Pause Telegram webhook for Cloud Run cutover**. It preserves queued Telegram updates.
7. Wait for in-flight requests to finish, export D1 again, and re-run the PostgreSQL importer.
8. Set `CLOUD_RUN_SERVICE_URL` and run **Connect Telegram webhook to Cloud Run**.
9. Test private chat, group chat, creator recognition, web search, Z.ai, and Gemini fallback.

No production webhook change is made by the deploy workflow. The webhook switch is a separate, explicit action.
