import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolveNodePackageManager(fileSet, pkg) {
  const pkgMgr = String(pkg?.packageManager || '').toLowerCase();
  const isBun = fileSet.has('bun.lockb') || fileSet.has('bun.lock') || pkgMgr.startsWith('bun@');
  if (isBun) {
    return {
      name: 'bun',
      baseImage: 'oven/bun:1-alpine',
      copyLock: 'COPY package*.json bun.lock* ./',
      installAll: 'RUN bun install --frozen-lockfile || bun install',
      installProd: 'RUN bun install --production --frozen-lockfile || bun install --production',
      buildCmd: 'RUN bun run build',
      startCmd: (hasStart, main) => (hasStart ? 'CMD ["bun", "run", "start"]' : `CMD ["bun", "${main}"]`),
      nextStartCmd: 'CMD ["sh", "-c", "bunx next start -p ${PORT:-3000} -H 0.0.0.0"]',
    };
  }

  const isPnpm = fileSet.has('pnpm-lock.yaml') || pkgMgr.startsWith('pnpm@');
  if (isPnpm) {
    return {
      name: 'pnpm',
      baseImage: 'node:20-alpine',
      copyLock: 'COPY package.json pnpm-lock.yaml* ./\nRUN corepack enable',
      installAll: 'RUN pnpm install --frozen-lockfile || pnpm install',
      installProd: 'RUN pnpm install --prod --frozen-lockfile || pnpm install --prod',
      buildCmd: 'RUN pnpm run build',
      startCmd: (hasStart, main) => (hasStart ? 'CMD ["pnpm", "start"]' : `CMD ["node", "${main}"]`),
      nextStartCmd: 'CMD ["sh", "-c", "pnpm exec next start -p ${PORT:-3000} -H 0.0.0.0"]',
    };
  }

  const isYarn = fileSet.has('yarn.lock') || pkgMgr.startsWith('yarn@');
  if (isYarn) {
    return {
      name: 'yarn',
      baseImage: 'node:20-alpine',
      copyLock: 'COPY package.json yarn.lock* ./\nRUN corepack enable',
      installAll: 'RUN yarn install --frozen-lockfile || yarn install',
      installProd: 'RUN yarn install --production --frozen-lockfile || yarn install --production',
      buildCmd: 'RUN yarn build',
      startCmd: (hasStart, main) => (hasStart ? 'CMD ["yarn", "start"]' : `CMD ["node", "${main}"]`),
      nextStartCmd: 'CMD ["sh", "-c", "npx next start -p ${PORT:-3000} -H 0.0.0.0"]',
    };
  }

  return {
    name: 'npm',
    baseImage: 'node:20-alpine',
    copyLock: 'COPY package*.json ./',
    installAll: 'RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi',
    installProd: 'RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi',
    buildCmd: 'RUN npm run build',
    startCmd: (hasStart, main) => (hasStart ? 'CMD ["npm", "start"]' : `CMD ["node", "${main}"]`),
    nextStartCmd: 'CMD ["sh", "-c", "npx next start -p ${PORT:-3000} -H 0.0.0.0"]',
  };
}

function buildStaticNginxCmd() {
  return 'CMD ["sh", "-c", "printf \'server { listen %s; root /usr/share/nginx/html; index index.html; location / { try_files $uri $uri/ /index.html; } }\\n\' \\"${PORT:-8080}\\" > /etc/nginx/conf.d/default.conf && nginx -g \'daemon off;\'"]';
}

/**
 * Classify a project and build a minimal fallback Dockerfile template
 * from directory entries and optional manifest file contents.
 */
export function classifyProject({
  files = [],
  packageJson = null,
  requirementsTxt = '',
  pyprojectToml = '',
  composerJson = '',
  gemfile = '',
  dockerfilePath = 'Dockerfile',
  composePath = '',
  wsgiModule = '',
}) {
  const fileSet = new Set(files.map((f) => f.toLowerCase()));
  const normalizedDf = String(dockerfilePath || 'Dockerfile').replace(/^\.\//, '');

  if (fileSet.has(normalizedDf.toLowerCase())) {
    return {
      projectType: 'docker',
      label: 'Dockerfile',
      hasDockerfile: true,
      suggestedPort: 3000,
      dockerfileContent: null,
    };
  }

  const composeCandidates = [
    composePath ? String(composePath).replace(/^\.\//, '').toLowerCase() : '',
    'docker-compose.yml',
    'docker-compose.yaml',
    'compose.yml',
    'compose.yaml',
  ].filter(Boolean);
  const matchedCompose = composeCandidates.find((c) => fileSet.has(c));
  if (matchedCompose && !fileSet.has('package.json') && !fileSet.has('requirements.txt') && !fileSet.has('go.mod')) {
    return {
      projectType: 'compose',
      label: `Docker Compose (${matchedCompose})`,
      hasDockerfile: false,
      hasCompose: true,
      composeFile: matchedCompose,
      suggestedPort: 3000,
      dockerfileContent: null,
    };
  }

  if (fileSet.has('package.json')) {
    const pkg = typeof packageJson === 'string' ? safeJsonParse(packageJson) : packageJson;
    const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
    const scripts = pkg?.scripts || {};
    const pm = resolveNodePackageManager(fileSet, pkg);

    if (deps.next) {
      return {
        projectType: 'nextjs',
        label: `Next.js (${pm.name})`,
        packageManager: pm.name,
        hasDockerfile: false,
        suggestedPort: 3000,
        dockerfileContent: [
          `FROM ${pm.baseImage}`,
          'WORKDIR /app',
          pm.copyLock,
          pm.installAll,
          'COPY . .',
          pm.buildCmd,
          'ENV NODE_ENV=production',
          'EXPOSE 3000',
          pm.nextStartCmd,
          '',
        ].join('\n'),
      };
    }

    const isSpaFramework = Boolean(
      deps.vite || deps['react-scripts'] || deps['@angular/cli'] || deps['@sveltejs/kit'] || deps.astro
    );
    if (isSpaFramework && scripts.build) {
      const baseLabel = deps.vite
        ? 'Vite / SPA'
        : deps['react-scripts']
          ? 'Create React App'
          : 'Frontend SPA';

      return {
        projectType: 'static-build',
        label: `${baseLabel} (${pm.name})`,
        packageManager: pm.name,
        hasDockerfile: false,
        suggestedPort: 8080,
        dockerfileContent: [
          `FROM ${pm.baseImage} AS builder`,
          'WORKDIR /app',
          pm.copyLock,
          pm.installAll,
          'COPY . .',
          pm.buildCmd,
          'RUN mkdir -p /out && if [ -d dist ]; then cp -r dist/. /out/; elif [ -d build ]; then cp -r build/. /out/; elif [ -d out ]; then cp -r out/. /out/; fi',
          '',
          'FROM nginx:alpine',
          'COPY --from=builder /out /usr/share/nginx/html',
          'EXPOSE 8080',
          buildStaticNginxCmd(),
          '',
        ].join('\n'),
      };
    }

    const needsBuild = Boolean(scripts.build && (deps.typescript || deps['@nestjs/cli'] || deps.tsx));
    const hasStart = Boolean(scripts.start);
    const safeMain =
      typeof pkg?.main === 'string' && /^[a-zA-Z0-9._/-]+$/.test(pkg.main) ? pkg.main : 'index.js';
    const cmdLine = pm.startCmd(hasStart, safeMain);

    const lines = [
      `FROM ${pm.baseImage}`,
      'WORKDIR /app',
      pm.copyLock,
      needsBuild ? pm.installAll : pm.installProd,
      'COPY . .',
    ];
    if (needsBuild) {
      lines.push(pm.buildCmd);
    }
    lines.push('ENV NODE_ENV=production', 'EXPOSE 3000', cmdLine, '');

    const frameworkLabel = deps['@nestjs/cli']
      ? 'NestJS'
      : deps.express
        ? 'Node.js (Express)'
        : deps.fastify
          ? 'Node.js (Fastify)'
          : 'Node.js';

    return {
      projectType: 'nodejs',
      label: `${frameworkLabel} (${pm.name})`,
      packageManager: pm.name,
      hasDockerfile: false,
      suggestedPort: 3000,
      dockerfileContent: lines.join('\n'),
    };
  }

  if (fileSet.has('requirements.txt') || fileSet.has('pyproject.toml')) {
    const manifest = `${requirementsTxt}\n${pyprojectToml}`.toLowerCase();
    const isFastApi = manifest.includes('fastapi') || manifest.includes('uvicorn');
    const isDjango = manifest.includes('django');
    const isFlask = manifest.includes('flask');
    const hasGunicorn = manifest.includes('gunicorn');

    const label = isFastApi
      ? 'Python (FastAPI)'
      : isDjango
        ? 'Python (Django · Gunicorn)'
        : isFlask
          ? 'Python (Flask)'
          : 'Python';

    let entryTarget = 'main:app';
    if (!fileSet.has('main.py') && fileSet.has('app.py')) entryTarget = 'app:app';
    else if (!fileSet.has('main.py') && fileSet.has('server.py')) entryTarget = 'server:app';

    let cmd = 'CMD ["sh", "-c", "python main.py"]';
    if (isFastApi) {
      cmd = `CMD ["sh", "-c", "uvicorn ${entryTarget} --host 0.0.0.0 --port \${PORT:-8000}"]`;
    } else if (isDjango) {
      const targetExpr = wsgiModule
        ? `${wsgiModule}:application`
        : '$(find . -maxdepth 3 -name wsgi.py | head -n1 | sed \'s|^\\./||; s|/|.|g; s|\\.py$||\'):application';
      cmd = wsgiModule
        ? `CMD ["sh", "-c", "gunicorn ${targetExpr} --bind 0.0.0.0:\${PORT:-8000} --workers \${WEB_CONCURRENCY:-2}"]`
        : 'CMD ["sh", "-c", "WSGI=$(find . -maxdepth 3 -name wsgi.py | head -n1 | sed \'s|^\\./||; s|/|.|g; s|\\.py$||\'); if [ -n \\"$WSGI\\" ]; then exec gunicorn \\"$WSGI:application\\" --bind 0.0.0.0:${PORT:-8000} --workers ${WEB_CONCURRENCY:-2}; else exec python manage.py runserver 0.0.0.0:${PORT:-8000}; fi"]';
    } else if (isFlask && hasGunicorn) {
      const wsgiTarget = fileSet.has('wsgi.py') ? 'wsgi:app' : entryTarget;
      cmd = `CMD ["sh", "-c", "gunicorn -b 0.0.0.0:\${PORT:-8000} ${wsgiTarget}"]`;
    } else if (fileSet.has('app.py')) {
      cmd = 'CMD ["sh", "-c", "python app.py"]';
    }

    const extraPip = isDjango && !hasGunicorn ? ' && pip install --no-cache-dir gunicorn' : '';
    const installStep = fileSet.has('requirements.txt')
      ? `COPY requirements.txt ./\nRUN pip install --no-cache-dir -r requirements.txt${extraPip}\nCOPY . .`
      : `COPY . .\nRUN pip install --no-cache-dir .${extraPip}`;

    return {
      projectType: 'python',
      label,
      hasDockerfile: false,
      suggestedPort: 8000,
      dockerfileContent: [
        'FROM python:3.12-slim',
        'WORKDIR /app',
        installStep,
        'EXPOSE 8000',
        cmd,
        '',
      ].join('\n'),
    };
  }

  if (fileSet.has('go.mod')) {
    return {
      projectType: 'go',
      label: 'Go',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: [
        'FROM golang:1.22-alpine AS builder',
        'WORKDIR /app',
        'COPY go.* ./',
        'RUN go mod download',
        'COPY . .',
        'RUN CGO_ENABLED=0 go build -o /app/server .',
        '',
        'FROM alpine:3.20',
        'WORKDIR /app',
        'COPY --from=builder /app/server /app/server',
        'EXPOSE 8080',
        'CMD ["/app/server"]',
        '',
      ].join('\n'),
    };
  }

  if (fileSet.has('cargo.toml')) {
    return {
      projectType: 'rust',
      label: 'Rust (Cargo)',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: [
        'FROM rust:1.82-slim AS builder',
        'WORKDIR /app',
        'COPY . .',
        'RUN cargo build --release && BIN=$(find target/release -maxdepth 1 -type f -executable ! -name "*.so" ! -name "*.d" | head -n 1) && cp "$BIN" /app/server',
        '',
        'FROM debian:bookworm-slim',
        'WORKDIR /app',
        'RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*',
        'COPY --from=builder /app/server /app/server',
        'EXPOSE 8080',
        'CMD ["/app/server"]',
        '',
      ].join('\n'),
    };
  }

  if (fileSet.has('pom.xml')) {
    return {
      projectType: 'java',
      label: 'Java (Maven)',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: [
        'FROM maven:3.9-eclipse-temurin-21 AS builder',
        'WORKDIR /app',
        'COPY . .',
        'RUN mvn -B -DskipTests package && JAR=$(find target -maxdepth 1 -name "*.jar" ! -name "*.original" | head -n 1) && cp "$JAR" /app/app.jar',
        '',
        'FROM eclipse-temurin:21-jre-alpine',
        'WORKDIR /app',
        'COPY --from=builder /app/app.jar /app/app.jar',
        'EXPOSE 8080',
        'CMD ["sh", "-c", "java -Dserver.port=${PORT:-8080} -jar /app/app.jar"]',
        '',
      ].join('\n'),
    };
  }

  if (fileSet.has('build.gradle') || fileSet.has('build.gradle.kts')) {
    return {
      projectType: 'java',
      label: 'Java (Gradle)',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: [
        'FROM gradle:8.10-jdk21-alpine AS builder',
        'WORKDIR /app',
        'COPY . .',
        'RUN if [ -x ./gradlew ]; then ./gradlew bootJar --no-daemon; else gradle bootJar --no-daemon; fi && JAR=$(find build/libs -maxdepth 1 -name "*.jar" ! -name "*-plain.jar" | head -n 1) && cp "$JAR" /app/app.jar',
        '',
        'FROM eclipse-temurin:21-jre-alpine',
        'WORKDIR /app',
        'COPY --from=builder /app/app.jar /app/app.jar',
        'EXPOSE 8080',
        'CMD ["sh", "-c", "java -Dserver.port=${PORT:-8080} -jar /app/app.jar"]',
        '',
      ].join('\n'),
    };
  }

  const hasCsproj = files.some((f) => /\.csproj$|\.sln$/i.test(f));
  if (hasCsproj) {
    return {
      projectType: 'dotnet',
      label: '.NET (ASP.NET Core)',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: [
        'FROM mcr.microsoft.com/dotnet/sdk:8.0 AS builder',
        'WORKDIR /app',
        'COPY . .',
        'RUN dotnet publish -c Release -o /out',
        '',
        'FROM mcr.microsoft.com/dotnet/aspnet:8.0',
        'WORKDIR /app',
        'COPY --from=builder /out .',
        'EXPOSE 8080',
        'CMD ["sh", "-c", "DLL=$(find . -maxdepth 1 -name \\"*.deps.json\\" | head -n 1 | sed \'s|\\.deps\\.json$|\\.dll|\'); ASPNETCORE_URLS=http://+:${PORT:-8080} exec dotnet \\"$DLL\\""]',
        '',
      ].join('\n'),
    };
  }

  if (fileSet.has('gemfile')) {
    const isRails = `${gemfile}`.toLowerCase().includes('rails') || fileSet.has('config.ru');
    const rubyCmd = fileSet.has('config.ru') || isRails
      ? 'CMD ["sh", "-c", "if [ -x bin/rails ]; then exec bundle exec rails server -b 0.0.0.0 -p ${PORT:-3000}; else exec bundle exec rackup -o 0.0.0.0 -p ${PORT:-3000}; fi"]'
      : 'CMD ["sh", "-c", "bundle exec ruby app.rb"]';
    return {
      projectType: 'ruby',
      label: isRails ? 'Ruby on Rails' : 'Ruby',
      hasDockerfile: false,
      suggestedPort: 3000,
      dockerfileContent: [
        'FROM ruby:3.3-slim',
        'WORKDIR /app',
        'RUN apt-get update && apt-get install -y --no-install-recommends build-essential libpq-dev git && rm -rf /var/lib/apt/lists/*',
        'COPY Gemfile* ./',
        'RUN bundle install',
        'COPY . .',
        'EXPOSE 3000',
        rubyCmd,
        '',
      ].join('\n'),
    };
  }

  if (fileSet.has('composer.json') || fileSet.has('index.php')) {
    const isLaravel = `${composerJson}`.toLowerCase().includes('laravel/framework') || fileSet.has('artisan');
    const lines = [
      'FROM php:8.3-apache',
      'WORKDIR /var/www/html',
      'RUN apt-get update && apt-get install -y --no-install-recommends unzip git libzip-dev && docker-php-ext-install pdo pdo_mysql zip && a2enmod rewrite && rm -rf /var/lib/apt/lists/*',
      'COPY --from=composer:2 /usr/bin/composer /usr/bin/composer',
      'COPY . .',
    ];
    if (fileSet.has('composer.json')) {
      lines.push('RUN composer install --no-dev --optimize-autoloader --no-interaction || composer install --no-interaction');
    }
    lines.push(
      'RUN if [ -d public ]; then sed -ri "s!/var/www/html!/var/www/html/public!g" /etc/apache2/sites-available/000-default.conf; fi',
      'RUN chown -R www-data:www-data /var/www/html',
      'EXPOSE 8080',
      'CMD ["sh", "-c", "sed -i \\"s/80/${PORT:-8080}/g\\" /etc/apache2/ports.conf /etc/apache2/sites-available/000-default.conf && exec apache2-foreground"]',
      ''
    );

    return {
      projectType: 'php',
      label: isLaravel ? 'PHP (Laravel)' : 'PHP',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: lines.join('\n'),
    };
  }

  if (fileSet.has('index.html')) {
    return {
      projectType: 'static',
      label: 'Static HTML',
      hasDockerfile: false,
      suggestedPort: 8080,
      dockerfileContent: [
        'FROM nginx:alpine',
        'COPY . /usr/share/nginx/html',
        'EXPOSE 8080',
        buildStaticNginxCmd(),
        '',
      ].join('\n'),
    };
  }

  return {
    projectType: 'unknown',
    label: 'Unknown',
    hasDockerfile: false,
    suggestedPort: 3000,
    dockerfileContent: null,
  };
}

function findWsgiModule(dirPath) {
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'venv') continue;
      if (existsSync(join(dirPath, entry.name, 'wsgi.py'))) {
        return `${entry.name}.wsgi`;
      }
    }
  } catch {
  }
  return '';
}

/**
 * Inspect a cloned repository directory (or monorepo subdirectory) and detect its project type.
 */
export function detectProjectFromDir(
  repoPath,
  dockerfilePath = 'Dockerfile',
  rootDirectory = '',
  composePath = ''
) {
  const baseRepo = resolve(repoPath);
  const effectivePath = rootDirectory ? resolve(baseRepo, rootDirectory) : baseRepo;
  if (effectivePath !== baseRepo && !effectivePath.startsWith(baseRepo + (baseRepo.endsWith('\\') || baseRepo.endsWith('/') ? '' : process.platform === 'win32' ? '\\' : '/'))) {
    throw new Error('Invalid root directory outside repository.');
  }
  if (!existsSync(effectivePath)) {
    throw new Error(`Monorepo root directory '${rootDirectory}' does not exist in repository.`);
  }

  const files = readdirSync(effectivePath);
  const readIfExists = (name) => {
    const p = join(effectivePath, name);
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  };

  if (composePath && existsSync(join(effectivePath, composePath))) {
    return {
      projectType: 'compose',
      label: `Docker Compose (${composePath})`,
      hasDockerfile: false,
      hasCompose: true,
      composeFile: composePath,
      suggestedPort: 3000,
      dockerfileContent: null,
      buildContextPath: effectivePath,
    };
  }

  const hasCustomDockerfile = existsSync(join(effectivePath, dockerfilePath));
  if (hasCustomDockerfile) {
    return {
      projectType: 'docker',
      label: 'Dockerfile',
      hasDockerfile: true,
      suggestedPort: 3000,
      dockerfileContent: null,
      buildContextPath: effectivePath,
    };
  }

  const result = classifyProject({
    files,
    packageJson: readIfExists('package.json') || null,
    requirementsTxt: readIfExists('requirements.txt'),
    pyprojectToml: readIfExists('pyproject.toml'),
    composerJson: readIfExists('composer.json'),
    gemfile: readIfExists('Gemfile'),
    dockerfilePath,
    composePath,
    wsgiModule: findWsgiModule(effectivePath),
  });

  return {
    ...result,
    buildContextPath: effectivePath,
  };
}
