# Urd on cloud machines and servers

Urd checks what an agent does on the machine where the agent runs. If your agents run on a cloud virtual machine or a shared server, install Urd there, the same way as on a laptop. Your databases and storage (RDS, Cloud SQL, S3, Azure SQL…) don't need Urd. Urd protects them by checking the commands agents run against them.

## What Urd checks for cloud resources

| Check | Examples | Default |
|---|---|---|
| `cloud-delete` | `aws … delete-*`, `aws s3 rm`, `gcloud … delete`, `az … delete`, `kubectl delete`, `helm uninstall`, `terraform destroy`, `pulumi destroy`, `fly apps destroy` | asks |
| `cloud-secret-read` | `aws secretsmanager get-secret-value`, `gcloud secrets versions access`, `az keyvault secret show`, `kubectl get secret -o yaml`, `terraform output -json`, `vercel env pull` | asks; can't be allowed for good |
| `cloud-access-change` | IAM roles and policies, new access keys, bucket policies, security-group openings, `gcloud … add-iam-policy-binding`, `az role assignment create`, cluster role bindings | asks; can't be allowed for good |
| `infra-apply-unattended` | `terraform apply -auto-approve`, `pulumi up --yes` | asks |
| `infra-apply` | `terraform apply`, `pulumi up` | noted (the shipped policy also asks before any apply) |

Reading a cloud secret marks the session like reading a `.env` file does. Anything the agent sends out afterwards gets a closer look.

Urd is one lock, and your cloud's permissions are the other. Give agents' credentials only what their work needs: read-only roles where possible, and nothing that reaches production unless it has to.

While you [let an agent cook](how-it-works.md#let-it-cook) without asking, everything marked "asks" above isn't run: it's saved for you to decide.

## Installing on a Linux machine

You need Node.js 22.13 or later. Name the account your agents run as. Don't use root: an agent running as root could switch Urd off.

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt-get install -y nodejs
V=0.28.2      # the newest is at https://github.com/TobiZtark/urd/releases
cd "$(mktemp -d)"
for f in urd-$V.tgz SHA256SUMS SHA256SUMS.sig; do curl -fsSLO "https://github.com/TobiZtark/urd/releases/download/v$V/$f"; done
echo 'releases@urd ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGRtFmvr+I0/SoiIWvEQECMjGVl7ItjQzR/lFyYaj064' > signers
ssh-keygen -Y verify -f signers -I releases@urd -n urd-release -s SHA256SUMS.sig < SHA256SUMS && sha256sum -c SHA256SUMS && sudo npm install -g "./urd-$V.tgz"
sudo urd install --user ubuntu
urd doctor
```

The middle lines download the signed release and install it only if its signature and checksum are right ([more](releases.md)). That signature is why these steps don't take it from npm by name.

Common account names are `ubuntu` (Ubuntu images), `ec2-user` (Amazon Linux), `azureuser` (Azure) and `admin` (Debian).

## Joining a company's control centre

For one machine, a person runs `sudo urd enroll <address> <token>` with a one-time command from the control centre.

For many machines (an image, an autoscaling group, a fleet of build servers), an admin makes a **cloud token** under *Add a machine → Cloud machines and servers*. You choose how many machines it can join and for how many days. Machines it joins are listed as cloud machines under that admin's name. Cloud machines that go quiet aren't reported, because they come and go with scaling. A cloud machine where Urd stops while the machine keeps running is still reported.

Install and join in one step:

```sh
sudo urd install --user ubuntu --enroll https://control.example.com urd_enroll_…
```

The company can [stop agents on these machines and set rules for them](how-it-works.md#a-computer-that-has-joined-a-company) like on any other. A token's name becomes the machines' team in the control centre, so give each group of servers its own.

### In a startup script (cloud-init, EC2 user data, GCE startup script, Azure custom data)

These run as root, so there's no `sudo`. Keep the token in your cloud's secret store and read it at boot, rather than writing it into the script.

```bash
#!/bin/bash
set -e
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
V=0.28.2      # the newest is at https://github.com/TobiZtark/urd/releases
cd "$(mktemp -d)"
for f in urd-$V.tgz SHA256SUMS SHA256SUMS.sig; do curl -fsSLO "https://github.com/TobiZtark/urd/releases/download/v$V/$f"; done
echo 'releases@urd ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGRtFmvr+I0/SoiIWvEQECMjGVl7ItjQzR/lFyYaj064' > signers
ssh-keygen -Y verify -f signers -I releases@urd -n urd-release -s SHA256SUMS.sig < SHA256SUMS
sha256sum -c SHA256SUMS
npm install -g "./urd-$V.tgz"
# AWS: the machine's role needs secretsmanager:GetSecretValue on this one secret.
TOKEN=$(aws secretsmanager get-secret-value --secret-id urd/cloud-token --query SecretString --output text)
urd install --user ubuntu --enroll https://control.example.com "$TOKEN"
```

On Google Cloud, read it with `gcloud secrets versions access latest --secret=urd-cloud-token`. On Azure, use `az keyvault secret show --vault-name … --name urd-cloud-token --query value -o tsv`.

## Not yet covered

- **Containers** (Kubernetes pods, Cloud Run, CI jobs). Urd needs to run beside the agent in the same container or pod. A container image for that isn't built yet.
- **Windows servers.** Urd runs on macOS and Linux.
