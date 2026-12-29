use anyhow::Result;
use codex_app_server_client::{AppServerClient, EmbeddedNetworkPolicy, cloud_backend};
use codex_config::LoaderOverrides;
use codex_core::config::Config;
use codex_core::config::{
    ConfigBuilder, bootstrap_auth_config, find_codex_home, load_config_toml_with_layer_stack,
};

// Load the CLI's login, network policy, residency and managed configuration.
pub async fn connect() -> Result<(AppServerClient, Config)> {
    let home = find_codex_home()?;
    let options = LoaderOverrides {
        ignore_project_config: true,
        ..Default::default()
    };
    let policy = EmbeddedNetworkPolicy::load(&options).await;
    let bootstrap = load_config_toml_with_layer_stack(&home, None, vec![], options.clone()).await?;
    let bundle = codex_cloud_config::managed_config_bundle_loader_for_storage(
        policy.bind_bootstrap_auth(bootstrap_auth_config(&home, &bootstrap)?),
        bootstrap.config_layer_stack.requirements_toml(),
        false,
        None,
    )
    .await?;
    let mut config = ConfigBuilder::default()
        .codex_home(home.to_path_buf())
        .loader_overrides(options.clone())
        .cloud_config_bundle(bundle)
        .build()
        .await?;
    policy.activate(&mut config);
    codex_login::default_client::set_default_client_residency_requirement(
        config.enforce_residency.value(),
    );
    let client = cloud_backend::connect_cli(
        &config,
        options,
        false,
        codex_cloud_config::managed_config_bundle_loader_for_auth,
    )
    .await
    .map_err(|_| anyhow::anyhow!("cloud connection failed"))?;
    Ok((client, config))
}
