#[tokio::main]
async fn main() {
    if let Err(e) = scanevm::web::run().await {
        eprintln!("scanevm-api: {e}");
        std::process::exit(1);
    }
}
