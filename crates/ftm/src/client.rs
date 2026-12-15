use eyre::{Result, WrapErr, bail};
use ftm_core::{
    paths,
    protocol::{Request, Response},
};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;

pub fn send(request: &Request) -> Result<Response> {
    request_on(request).map(|(response, _)| response)
}

/// Sends a request that turns the connection into a stream, and returns the rest of it once ftmd says `Ok`. Reading
/// it has no timeout.
pub fn stream(request: &Request) -> Result<BufReader<UnixStream>> {
    let (response, reader) = request_on(request)?;
    if !matches!(response, Response::Ok) {
        bail!("unexpected response from ftmd");
    }
    reader.get_ref().set_read_timeout(None)?;
    Ok(reader)
}

fn request_on(request: &Request) -> Result<(Response, BufReader<UnixStream>)> {
    let socket = paths::socket_path();
    let mut stream = UnixStream::connect(&socket)
        .wrap_err_with(|| format!("connecting to ftmd at {} (is it running?)", socket.display()))?;
    stream.set_read_timeout(Some(request.reply_timeout()))?;
    let mut line = serde_json::to_vec(request)?;
    line.push(b'\n');
    stream.write_all(&line)?;

    let mut reader = BufReader::new(stream);
    let mut reply = String::new();
    reader.read_line(&mut reply).wrap_err("waiting for ftmd to reply")?;
    if reply.is_empty() {
        bail!("ftmd closed the connection without replying");
    }
    match serde_json::from_str(&reply)? {
        Response::Error { message } => bail!(message),
        response => Ok((response, reader)),
    }
}
