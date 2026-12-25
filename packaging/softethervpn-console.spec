%global github_owner Leuca
%global frontend_dir %{_datadir}/%{name}
%global gateway_dir %{_libexecdir}/%{name}/gateway
%global selinux_module softethervpn_console
%global selinux_package_dir %{_datadir}/selinux/packages/targeted

Name:           softethervpn-console
Version:        0
Release:        1%{?dist}
Summary:        Web management console for SoftEther VPN Server

License:        MIT AND 0BSD AND Apache-2.0 AND BSD-3-Clause AND BlueOak-1.0.0 AND ISC
URL:            https://github.com/%{github_owner}/%{name}
Source0:        https://github.com/%{github_owner}/%{name}/archive/v%{version}/%{name}-%{version}.tar.gz
Source1:        %{name}-%{version}-nm-prod.tgz
Source2:        %{name}-%{version}-nm-dev.tgz
Source3:        %{name}-%{version}-bundled-licenses.txt
Source4:        %{name}.service
Source5:        %{name}.sysconfig

BuildArch:      noarch
ExclusiveArch:  %{nodejs_arches} noarch

BuildRequires:  bzip2
BuildRequires:  make
BuildRequires:  nodejs-packaging
BuildRequires:  npm
BuildRequires:  selinux-policy-devel
BuildRequires:  systemd-rpm-macros
Requires:       /usr/bin/node
%{?systemd_requires}

# The application has no supported system-module build. Fedora's Node.js
# guidelines therefore permit bundled modules and require them to be declared.
# This marker is replaced with lockfile-derived Provides by build-srpm.sh.
# @BUNDLED_PROVIDES@

%description
SoftEther VPN Console is a browser-based management interface for SoftEther
VPN Server. This package contains the browser application and its managed
gateway. The gateway serves the application over HTTP and proxies JSON-RPC
requests to a server selected at login. Public TLS must be provided by a
trusted reverse proxy.

%package selinux
Summary:        SELinux policy for the managed SoftEther VPN Console gateway
Requires:       %{name} = %{version}-%{release}
Supplements:    (%{name} and selinux-policy-targeted)
Requires:       policycoreutils
Requires(postun): libselinux-utils
%{?selinux_requires_min}

%description selinux
Targeted SELinux policy for the systemd-managed console gateway.
It confines the gateway separately from the VPN server and permits
outbound TCP connections to VPN servers on any port.

%prep
%autosetup -n %{name}-%{version}

cp -p %{SOURCE3} .

# Dependency archives are produced by Fedora's nodejs-packaging-bundler in the
# release workflow. RPM builds remain offline and never contact npmjs.org.
tar -xzf %{SOURCE1}
tar -xzf %{SOURCE2}

mv node_modules_dev node_modules
mv gateway/node_modules_dev gateway/node_modules
rm -rf node_modules_prod

%build
export NODE_OPTIONS=--max-old-space-size=4096
npm run build:managed
npm --prefix gateway run build
%make_build -C packaging/selinux -f %{_datadir}/selinux/devel/Makefile %{selinux_module}.pp
bzip2 -9 packaging/selinux/%{selinux_module}.pp

%check
export NODE_OPTIONS=--max-old-space-size=4096
# The release gate runs Vitest with Rollup's platform-specific optional module.
# Fedora's dependency bundler intentionally omits optional modules.
npm run type-check:all

%install
install -d %{buildroot}%{frontend_dir}
cp -a dist/. %{buildroot}%{frontend_dir}/

install -d %{buildroot}%{gateway_dir}/node_modules
install -p -m 0644 gateway/package.json %{buildroot}%{gateway_dir}/package.json
cp -a gateway/dist %{buildroot}%{gateway_dir}/dist
cp -a gateway/node_modules_prod/. %{buildroot}%{gateway_dir}/node_modules/
# A labeled entry point for the confined service, without relabeling Node.
sed -i '1i #!/usr/bin/node' %{buildroot}%{gateway_dir}/dist/server.js
chmod 0755 %{buildroot}%{gateway_dir}/dist/server.js

install -D -p -m 0644 %{SOURCE4} %{buildroot}%{_unitdir}/%{name}.service
install -D -p -m 0644 %{SOURCE5} %{buildroot}%{_sysconfdir}/sysconfig/%{name}
install -D -p -m 0644 packaging/selinux/selinux.conf \
    %{buildroot}%{_unitdir}/%{name}.service.d/selinux.conf
install -D -p -m 0644 packaging/selinux/%{selinux_module}.pp.bz2 \
    %{buildroot}%{selinux_package_dir}/%{selinux_module}.pp.bz2
install -p -m 0644 packaging/selinux/%{selinux_module}_ports.cil \
    %{buildroot}%{selinux_package_dir}/

%post
%systemd_post %{name}.service

%preun
%systemd_preun %{name}.service

%postun
%systemd_postun_with_restart %{name}.service

%pre selinux
%selinux_relabel_pre -s targeted

%post selinux
%selinux_modules_install -s targeted %{selinux_package_dir}/%{selinux_module}.pp.bz2 %{selinux_package_dir}/%{selinux_module}_ports.cil

%posttrans selinux
%selinux_relabel_post -s targeted

%postun selinux
%selinux_modules_uninstall -s targeted %{selinux_module}_ports %{selinux_module}
if [ "$1" -eq 0 ] && [ "${SELINUXTYPE:-}" = targeted ] && selinuxenabled; then
    # Do not leave files labeled with a type that no longer exists.
    for path in %{frontend_dir} %{_libexecdir}/%{name}; do
        if [ -e "$path" ]; then
            restorecon -Ri "$path"
        fi
    done
fi

%files
%license LICENSE
%license %{name}-%{version}-bundled-licenses.txt
%doc README.md
%doc gateway/README.md
%doc packaging/README.md
%config(noreplace) %{_sysconfdir}/sysconfig/%{name}
%{_unitdir}/%{name}.service
%{frontend_dir}
%{_libexecdir}/%{name}

%files selinux
%license LICENSE
%{_unitdir}/%{name}.service.d/
%{selinux_package_dir}/%{selinux_module}.pp.bz2
%{selinux_package_dir}/%{selinux_module}_ports.cil

%changelog
# @RELEASE_CHANGELOG@
