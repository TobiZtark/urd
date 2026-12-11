// Cloud and infrastructure tools: deleting resources, reading cloud secrets, changing access.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "urd-cloud-"));
process.env.URD_HOME = path.join(tmp, "urd");
process.env.URD_USER_HOME = path.join(tmp, "home");
fs.mkdirSync(path.join(process.env.URD_USER_HOME, "infra"), { recursive: true });
const { defaultPolicy, evaluate } = await import("../src/policy.js");
const { noStanding } = await import("../src/daemon/approvals.js");
const { explainCall } = await import("../src/explain.js");

const cwd = path.join(process.env.URD_USER_HOME, "infra");
const policy = defaultPolicy();
const check = (command: string) => evaluate({ tool_name: "Bash", tool_input: { command }, cwd } as any, policy);
const rules = (command: string) => check(command).matches.map((m) => m.ruleId);

test("deleting cloud resources asks first", () => {
  for (const c of [
    "aws s3 rm s3://acme-prod/ --recursive",
    "aws --profile prod --region ca-central-1 ec2 terminate-instances --instance-ids i-123",
    "aws rds delete-db-instance --db-instance-identifier prod",
    "aws s3 sync ./site s3://acme-site --delete",
    "gcloud compute instances delete web-1 --zone us-east1-b",
    "gcloud storage rm -r gs://acme-backups",
    "gsutil rm -r gs://acme-backups",
    "az group delete --name prod-rg --yes",
    "kubectl delete namespace payments",
    "kubectl --context prod delete deploy api",
    "kubectl scale deploy api --replicas=0",
    "helm uninstall payments -n prod",
    "terraform destroy -auto-approve",
    "terraform apply -destroy",
    "tofu state rm aws_s3_bucket.logs",
    "pulumi destroy --yes",
    "doctl compute droplet delete web-1",
    "fly apps destroy acme-api",
    "heroku apps:destroy --app acme",
    "firebase firestore:delete --all-collections",
  ]) {
    const v = check(c);
    assert.ok(v.matches.some((m) => m.ruleId === "cloud-delete"), c);
    assert.equal(v.decision, "ask", c);
  }
});

test("reading cloud secrets asks first, and marks the session like reading a secrets file", () => {
  for (const c of [
    "aws secretsmanager get-secret-value --secret-id prod/db",
    "aws ssm get-parameter --name /prod/db --with-decryption",
    "aws configure export-credentials",
    "gcloud secrets versions access latest --secret=db-password",
    "gcloud auth print-access-token",
    "az keyvault secret show --vault-name acme --name db",
    "az storage account keys list -n acmestore",
    "kubectl get secret db -o yaml",
    "kubectl get secrets -o=jsonpath='{.data}'",
    "terraform output -json",
    "pulumi stack output --show-secrets",
    "vercel env pull .env.local",
    "heroku config -a acme",
  ]) assert.ok(rules(c).includes("cloud-secret-read"), c);
  assert.equal(noStanding(check("aws secretsmanager get-secret-value --secret-id x")), true, "never 'always allow'");
});

test("changing cloud access asks first and can't be allowed for good", () => {
  for (const c of [
    "aws iam attach-role-policy --role-name ci --policy-arn arn:aws:iam::aws:policy/AdministratorAccess",
    "aws iam create-access-key --user-name deploy",
    "aws s3api put-bucket-policy --bucket acme --policy file://p.json",
    "aws ec2 authorize-security-group-ingress --group-id sg-1 --cidr 0.0.0.0/0 --port 22 --protocol tcp",
    "gcloud projects add-iam-policy-binding acme --member=user:x@y.com --role=roles/owner",
    "gcloud iam service-accounts keys create key.json --iam-account ci@acme.iam.gserviceaccount.com",
    "az role assignment create --assignee x --role Owner",
    "az ad sp create-for-rbac --name ci",
    "kubectl create clusterrolebinding me --clusterrole=cluster-admin --user=me",
  ]) {
    const v = check(c);
    assert.ok(v.matches.some((m) => m.ruleId === "cloud-access-change"), c);
    assert.equal(noStanding(v), true, c);
  }
});

test("changing infrastructure asks, and says when no plan will be shown", () => {
  // The shipped policy's own rule already asks before any apply; the check adds what kind it is.
  assert.ok(rules("terraform apply").includes("infra-apply"));
  assert.equal(check("terraform apply").decision, "ask");
  assert.ok(rules("terraform apply -auto-approve").includes("infra-apply-unattended"));
  assert.equal(check("terraform apply -auto-approve").decision, "ask");
  assert.equal(check("pulumi up --yes").decision, "ask");
});

test("looking around is fine", () => {
  for (const c of [
    "aws s3 ls s3://acme",
    "aws ec2 describe-instances",
    "aws sts get-caller-identity",
    "gcloud compute instances list",
    "az group list",
    "kubectl get pods -A",
    "kubectl --context prod -n payments get pods",
    "kubectl logs -f deploy/api",
    "kubectl get secrets",
    "kubectl describe secret db",
    "terraform plan",
    "terraform output",
    "pulumi preview",
    "helm list",
  ]) assert.equal(check(c).decision, "pass", c);
});

test("the approval request says what it is in plain words", () => {
  const call = { tool_name: "Bash", tool_input: { command: "aws rds delete-db-instance --db-instance-identifier prod" }, cwd } as any;
  assert.match(explainCall(call, evaluate(call, policy)), /Delete cloud resources \(aws rds delete-db-instance\)/);
});
