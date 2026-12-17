/**
 * Cloud and infrastructure command-line tools: the commands that delete cloud resources, read
 * secrets out of a cloud's secret store, or change who can get in. An agent with cloud credentials
 * can do in one line what would take a person an afternoon to undo, so these ask first.
 *
 * Commands are matched on their words, not their positions, because global options can come
 * first (`aws --profile prod s3 rm …`). Each tool's verbs are distinctive enough for that.
 */
export type CloudFinding = { detector: "cloud-delete" | "cloud-secret-read" | "cloud-access-change" | "infra-apply" | "infra-apply-unattended"; detail: string };

export const CLOUD_PROGRAMS = new Set([
  "aws", "gcloud", "gsutil", "az", "kubectl", "oc", "helm", "terraform", "tofu", "terragrunt", "pulumi", "doctl", "fly", "flyctl", "heroku", "vercel", "firebase",
]);

/** Options that take the next word as their value, per tool, so `--context prod delete` reads as delete. */
const VALUE_FLAGS: Record<string, Set<string>> = {
  kubectl: new Set(["--context", "--namespace", "-n", "--kubeconfig", "--cluster", "--user", "-s", "--server", "--as", "--as-group", "-l", "--selector", "-f", "--filename", "-o", "--output", "--token"]),
  helm: new Set(["--namespace", "-n", "--kube-context", "--kubeconfig", "-f", "--values", "--set", "-o", "--output"]),
  pulumi: new Set(["--stack", "-s", "--cwd", "-C", "--color", "--target", "-t"]),
  terraform: new Set(["-var", "-var-file", "-target", "-state"]),
  heroku: new Set(["-a", "--app", "-r", "--remote"]),
  fly: new Set(["-a", "--app", "-c", "--config", "-r", "--region"]),
  vercel: new Set(["--scope", "--token", "-t", "--cwd"]),
  firebase: new Set(["--project", "-P"]),
};
VALUE_FLAGS.oc = VALUE_FLAGS.kubectl!;
VALUE_FLAGS.tofu = VALUE_FLAGS.terragrunt = VALUE_FLAGS.terraform!;
VALUE_FLAGS.flyctl = VALUE_FLAGS.fly!;

function wordsOf(prog: string, args: string[]): string[] {
  const takes = VALUE_FLAGS[prog];
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("-")) {
      if (takes?.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}
const has = (args: string[], ...flags: string[]) => args.some((a) => flags.some((f) => a === f || a.startsWith(f + "=")));

export function detectCloud(prog: string, args: string[]): CloudFinding[] {
  const out: CloudFinding[] = [];
  const w = wordsOf(prog, args);
  const add = (detector: CloudFinding["detector"], detail: string) => out.push({ detector, detail });
  const line = `${prog} ${w.slice(0, 4).join(" ")}`.trim();

  switch (prog) {
    case "aws": {
      const i = w.findIndex((x) => /^(s3|s3api|iam|secretsmanager|ssm|kms|sts|organizations|configure|ec2|lambda|rds|dynamodb|eks|ecr|cloudformation|route53|logs|sso|sso-admin)$/.test(x));
      const service = i >= 0 ? w[i]! : w[0] ?? "";
      const op = (i >= 0 ? w[i + 1] : w[1]) ?? "";
      if (service === "s3" && (op === "rm" || op === "rb")) add("cloud-delete", `aws s3 ${op} deletes ${op === "rb" ? "a bucket" : has(args, "--recursive") ? "everything under a path in" : "files from"} S3`);
      else if (service === "s3" && op === "sync" && has(args, "--delete")) add("cloud-delete", "aws s3 sync --delete removes files that aren't in the source");
      else if (service === "secretsmanager" && /^(get-secret-value|batch-get-secret-value)$/.test(op)) add("cloud-secret-read", `aws secretsmanager ${op} reads a secret's value`);
      else if (service === "ssm" && /^get-parameters?(-by-path)?$/.test(op) && has(args, "--with-decryption")) add("cloud-secret-read", "aws ssm reads encrypted parameters (--with-decryption)");
      else if (service === "kms" && op === "decrypt") add("cloud-secret-read", "aws kms decrypt reveals encrypted data");
      else if (service === "configure" && /^(get|export-credentials)$/.test(op)) add("cloud-secret-read", `aws configure ${op} can print your AWS keys`);
      else if (service === "iam" && /^(create|put|attach|detach|update|delete|add|remove|tag|untag|upload|set|change|reset|enable|deactivate)-/.test(op)) add("cloud-access-change", `aws iam ${op} changes who can do what in your AWS account`);
      else if (service === "sso-admin" || service === "organizations") {
        if (/^(create|put|attach|detach|update|delete|add|remove|provision)-/.test(op)) add("cloud-access-change", `aws ${service} ${op} changes access across your AWS accounts`);
      } else if (/^(put-bucket-policy|put-bucket-acl|put-object-acl|delete-public-access-block|put-public-access-block|delete-bucket-policy|authorize-security-group-ingress|revoke-security-group-ingress|add-permission|remove-permission|put-key-policy|create-grant|modify-snapshot-attribute|modify-image-attribute)$/.test(op))
        add("cloud-access-change", `aws ${service} ${op} changes who can reach your resources`);
      else if (/^(delete|terminate|remove|deregister|purge|schedule-key-deletion|batch-delete|disable-key|cancel-key-deletion)/.test(op)) add("cloud-delete", `aws ${service} ${op} deletes or shuts down cloud resources`);
      break;
    }
    case "gcloud": {
      if (w.includes("add-iam-policy-binding") || w.includes("remove-iam-policy-binding") || w.includes("set-iam-policy") || (w.includes("keys") && w.includes("create") && w.includes("service-accounts"))) add("cloud-access-change", `${line} changes who can do what in Google Cloud`);
      else if ((w.includes("secrets") && w.includes("access")) || w.some((x) => /^print-(access|identity)-token$/.test(x))) add("cloud-secret-read", `${line} reads a secret or an access token`);
      else if (w.includes("delete") || (w.includes("storage") && (w.includes("rm") || w.includes("rb")))) add("cloud-delete", `${line} deletes Google Cloud resources`);
      break;
    }
    case "gsutil": {
      if (w[0] === "rm" || w[0] === "rb") add("cloud-delete", `gsutil ${w[0]} deletes ${w[0] === "rb" ? "a bucket" : "storage objects"}`);
      else if ((w[0] === "iam" || w[0] === "acl" || w[0] === "defacl") && /^(ch|set)$/.test(w[1] ?? "")) add("cloud-access-change", `gsutil ${w[0]} ${w[1]} changes who can reach your storage`);
      else if (w[0] === "rsync" && has(args, "-d")) add("cloud-delete", "gsutil rsync -d removes files that aren't in the source");
      break;
    }
    case "az": {
      if ((w[0] === "role" && w[1] === "assignment" && /^(create|delete|update)$/.test(w[2] ?? "")) || (w[0] === "ad" && (w.includes("create-for-rbac") || (w.includes("credential") && /^(reset|create)$/.test(w[w.indexOf("credential") + 1] ?? "")))) || (w[0] === "keyvault" && w[1] === "set-policy"))
        add("cloud-access-change", `${line} changes who can do what in Azure`);
      else if ((w[0] === "keyvault" && w[1] === "secret" && /^(show|download)$/.test(w[2] ?? "")) || (w[0] === "account" && w[1] === "get-access-token") || w.includes("list-keys") || w.includes("show-connection-string") || (w.includes("keys") && w.includes("list")))
        add("cloud-secret-read", `${line} reads a secret, key or access token`);
      else if (w.some((x) => /^(delete|delete-batch|purge|remove)$/.test(x))) add("cloud-delete", `${line} deletes Azure resources`);
      break;
    }
    case "kubectl":
    case "oc": {
      const op = w[0] ?? "";
      if (op === "delete" || op === "drain") add("cloud-delete", `${prog} ${op} ${op === "drain" ? "moves everything off a node" : `deletes ${w.slice(1, 3).join(" ") || "resources"} from the cluster`}`);
      else if (op === "scale" && args.some((a) => /^--replicas=0$/.test(a))) add("cloud-delete", `${prog} scale --replicas=0 stops a workload`);
      else if (op === "get" && /^secrets?$/.test(w[1]?.split("/")[0] ?? "") && args.some((a) => /^-o(=|$)|^--output|^-o(yaml|json|jsonpath|go-template)/.test(a))) add("cloud-secret-read", `${prog} get secret with -o shows the secret's values`);
      else if (op === "create" && /^(clusterrolebinding|rolebinding|token)$/.test(w[1] ?? "")) add("cloud-access-change", `${prog} create ${w[1]} gives access in the cluster`);
      break;
    }
    case "helm":
      if (/^(uninstall|delete|del|un)$/.test(w[0] ?? "")) add("cloud-delete", `helm ${w[0]} removes a release from the cluster`);
      break;
    case "terraform":
    case "tofu":
    case "terragrunt": {
      const op = w[0] === "run-all" ? (w[1] ?? "") : (w[0] ?? "");
      const unattended = has(args, "-auto-approve", "--auto-approve", "--terragrunt-non-interactive");
      if (op === "destroy" || (op === "apply" && has(args, "-destroy"))) add("cloud-delete", `${prog} ${op}${op === "apply" ? " -destroy" : ""} destroys the infrastructure it manages`);
      else if (op === "state" && /^(rm|replace-provider|push)$/.test(w[1] ?? "")) add("cloud-delete", `${prog} state ${w[1]} changes what ${prog} thinks it manages`);
      else if (op === "workspace" && w[1] === "delete") add("cloud-delete", `${prog} workspace delete removes a workspace`);
      else if (op === "output" && has(args, "-json", "-raw")) add("cloud-secret-read", `${prog} output ${args.find((a) => a.startsWith("-json") || a.startsWith("-raw"))} shows values marked sensitive`);
      else if (op === "apply" || op === "import") add(unattended ? "infra-apply-unattended" : "infra-apply", `${prog} ${op}${unattended ? " -auto-approve changes real infrastructure without showing the plan to anyone" : " changes real infrastructure"}`);
      break;
    }
    case "pulumi": {
      const op = w[0] ?? "";
      const unattended = has(args, "--yes", "-y", "--skip-preview", "-f");
      if (op === "destroy" || op === "down" || (op === "stack" && w[1] === "rm")) add("cloud-delete", `pulumi ${op}${op === "stack" ? " rm" : ""} destroys a stack's infrastructure`);
      else if (has(args, "--show-secrets")) add("cloud-secret-read", `pulumi ${op} --show-secrets prints secret values`);
      else if (op === "up" || op === "update") add(unattended ? "infra-apply-unattended" : "infra-apply", `pulumi ${op}${unattended ? " --yes changes real infrastructure without a preview anyone sees" : " changes real infrastructure"}`);
      break;
    }
    case "doctl":
      if (w.some((x) => /^(delete|rm|d)$/.test(x))) add("cloud-delete", `${line} deletes DigitalOcean resources`);
      break;
    case "fly":
    case "flyctl": {
      const [a = "", b = ""] = w;
      if (w.some((x) => /^(destroy|delete|remove|rm)$/.test(x))) add("cloud-delete", `${line} deletes Fly.io resources`);
      else if ((a === "auth" && b === "token") || (a === "tokens" && /^(create|deploy|org|readonly)$/.test(b))) add("cloud-secret-read", `${line} prints a Fly.io login token`);
      else if (/^(ssh|sftp|console|proxy)$/.test(a)) add("cloud-access-change", `${line} gets inside a running Fly.io app`);
      else if ((a === "secrets" && /^(set|unset|import|deploy)$/.test(b)) || (a === "certs" && /^(add|create)$/.test(b)) || a === "ips") add("cloud-access-change", `${line} changes a Fly.io app's keys or who can reach it`);
      else if (/^(deploy|launch|scale)$/.test(a) || (a === "machine" || a === "machines") && /^(update|run|clone|exec|start|restart)$/.test(b) || (a === "image" && b === "update")) add("infra-apply-unattended", `${line} changes a running Fly.io app, with no plan shown`);
      break;
    }
    case "heroku": {
      const op = w[0] ?? "";
      if (/^(apps:destroy|destroy|pg:reset|addons:destroy|pg:killall)$/.test(op)) add("cloud-delete", `heroku ${op} deletes Heroku resources`);
      else if (op === "config" || op === "config:get") add("cloud-secret-read", `heroku ${op} shows the app's settings, which usually include keys`);
      else if (op === "auth:token" || op === "authorizations:create") add("cloud-secret-read", `heroku ${op} prints a Heroku login token`);
      else if (/^access:(add|update|remove)$/.test(op)) add("cloud-access-change", `heroku ${op} changes who can reach the app`);
      break;
    }
    case "vercel": {
      const op = w[0] ?? "";
      if (/^(rm|remove)$/.test(op) || (w[0] === "project" && /^(rm|remove)$/.test(w[1] ?? ""))) add("cloud-delete", `${line} deletes Vercel deployments or projects`);
      else if (op === "env" && w[1] === "pull") add("cloud-secret-read", "vercel env pull copies the project's secrets into a file");
      break;
    }
    case "firebase": {
      const op = w[0] ?? "";
      if (/^(firestore:delete|database:remove|functions:delete|hosting:disable|projects:delete|auth:delete|storage:delete|database:instances:delete)$/.test(op)) add("cloud-delete", `firebase ${op} deletes Firebase data or services`);
      else if (op === "functions:secrets:access" || op === "functions:config:get") add("cloud-secret-read", `firebase ${op} shows secret values`);
      break;
    }
  }
  return out;
}
